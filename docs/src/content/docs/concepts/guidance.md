---
title: Context and instructions
description: Help the model understand short labels, sections and whole documents.
aiGenerated: true
---

The bookshop has two buttons labelled “Return”. One starts a book return
(`Devolver`); the other goes back to the previous screen (`Voltar`).
Both translations are right in European Portuguese (`pt-PT`). **Context**
explains which meaning fits. Readers see only the translated label.

## Give each message a hint

For [`translate-ui`](/cli/translate-ui/#context-files), put the hints beside
the English catalog. Use the same keys in both files.

```json title="en-GB.json"
{
  "orders": { "return": "Return" },
  "navigation": { "return": "Return" }
}
```

```json title="en-GB.context.json"
{
  "orders": { "return": "Button to send a purchased book back to the shop." },
  "navigation": { "return": "Button to go back to the previous screen." }
}
```

Only ambiguous messages need hints. Adding a hint leaves existing translations
in place. To try it on one button, clear just that value in `pt-PT.json` and
run `polystella translate-ui` again.

## How much text does the explanation cover?

| Scope    | Example                                       | Applies to                                            |
| -------- | --------------------------------------------- | ----------------------------------------------------- |
| Document | “Help for customers who bought books online.” | The whole article or all messages in one catalog call |
| Group    | Heading path: Help center → Orders → Returns  | The section under those headings                      |
| Segment  | “Go back to the previous screen.”             | One button                                            |

In Astro, [Markdown `contextKeys`](/adapters/markdown/#configuration) can
supply document context from frontmatter. A segment hint takes priority over
section headings. Document context can help select [glossary entries](/concepts/glossaries/#which-entries-each-message-gets);
headings supplied as context and segment hints alone cannot.

A **group** keeps related segments together for meaning. A **batch** is what
fits in one model call. If a section spans several [batches](/providers/batching/),
each part keeps its heading path.

## When to give an instruction

- For consistent wording across the shop, add a [preferred translation](/concepts/glossaries/),
  such as “basket” → “cesto”. Avoid a single rule for an ambiguous word like “Return”.
- For a lasting writing preference, add a style rule such as “Use short button labels.”
- For one request with Core, use `callerInstructions`, for example “Address
  readers informally in this newsletter.” This takes priority over project
  context, notes and style rules for that request. Preferred translations,
  do-not-translate terms and [formatting checks](/concepts/validation/) still apply.
