---
title: How translation works
description: Follow a bookshop article and a checkout button from English to European Portuguese.
aiGenerated: true
---

A bookshop wants Portuguese readers to be able to buy a book and return it.
The team writes in English (`en-GB`, the **source locale**) and translates into
European Portuguese (`pt-PT`, the **target locale**).

## What gets translated?

The bookshop is one **project** with two **content sources**. Each source
contains **items** the team updates independently. PolyStella translates the
pieces of text inside each item, called **segments**.

|                       | Help center               | Mobile app                 |
| --------------------- | ------------------------- | -------------------------- |
| Item                  | Article: “Return a book”  | Message: `basket.checkout` |
| Segment               | Heading: “Start a return” | Button: “Go to checkout”   |
| Translation (`pt-PT`) | Iniciar uma devolução     | Finalizar a compra         |

Changing the heading creates a new **revision** of the article. The button
has just one segment, even if its [catalog](/concepts/catalog-messages/)
stores hundreds of messages in one file.

## From source to reader

1. **Choose the text.** A Markdown adapter separates headings and paragraphs
   from formatting. For a catalog, the message value changes and the key
   `basket.checkout` stays the same.
2. **Explain the meaning.** [Context](/concepts/guidance/) tells the model
   that “return” means sending a book back. A [glossary](/concepts/glossaries/)
   gives the preferred translation “basket” → “cesto” for the shop's messages.
3. **Translate and check.** Related segments can travel together. PolyStella
   [checks the result](/concepts/validation/) for problems such as a missing
   placeholder and can ask the model to correct it.
4. **Use the result.** The translated heading goes back into the article.
   The app looks up the button by its original key. On later runs, the
   integration decides [what it can reuse](/concepts/reuse/).

## Choose where to start

- **Astro:** [Build translated pages](/getting-started/quick-start/) or
  [use catalogs only](/concepts/mode-boundary/#catalog-only-mode).
- **EmDash:** [Choose which fields to translate](/emdash/admin-ui/#collections)
  and review translations in the editor.
- **Command line:** [Fill empty catalog messages](/cli/translate-ui/) and
  [check the result](/cli/check-ui/).
- **Your own application:** [Core exports](/reference/exports/) let you
  work with segments and catalogs directly. Your app decides where to save them.
