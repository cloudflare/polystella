---
title: AI translation markers in Astro
description: Show readers when AI translated a page and identify the model and translation date.
aiGenerated: true
---

When PolyStella translates a Markdown article in Astro, it adds three
fields to the translated file's frontmatter. Together they form the
**AI marker**.

```yaml
aiTranslated: true
aiTranslationModel: "@cf/deepseek-ai/deepseek-v4.1-flash-1017"
aiTranslatedAt: "2025-04-12T14:23:01.000Z"
```

`aiTranslationModel` identifies the model. `aiTranslatedAt` records the
translation time. PolyStella saves these fields with the file in the
[R2 cache](/concepts/r2-cache/), so a rebuild that reuses the Portuguese
returns article still shows its original translation date.

## Schema extension

`polystellaCollections` adds optional marker fields to supported collection
schemas. If Astro reports that your schema needs manual extension, add:

```ts
const markerFields = {
  aiTranslated: z.boolean().optional(),
  aiTranslationModel: z.string().optional(),
  aiTranslatedAt: z.union([z.string(), z.date()]).optional(),
};
```

The timestamp accepts either a string or a date because YAML readers can
interpret timestamps differently. [File overrides](/concepts/overrides/)
keep the fields you supply. If you copy a generated file to create a human
translation, review its marker fields too.

## Using the marker in templates

```astro
---
const entry = await Astro.locals.getLocalizedEntry("help", "returns");
---

{entry?.data.aiTranslated && <p>{Astro.locals.t("notice.aiTranslated")}</p>}
```

Add `notice.aiTranslated` to your [catalog](/concepts/catalog-messages/):
“Translated by AI” in English and “Traduzido por IA” in `pt-PT`.
Use [`isLocalized` and `locale`](/runtime-api/locals/) to check which
locale the reader actually received.
