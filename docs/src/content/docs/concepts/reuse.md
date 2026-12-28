---
title: Translation cache and memory
description: Decide what to reuse, where to keep a correction and when a new translation is needed.
aiGenerated: true
---

Yesterday the bookshop translated “Start a return” as “Iniciar uma devolução”.
Today it rebuilds the same article. Tomorrow it adds the same words to a
button. Those are two different decisions about reuse.

| Question                              | Concept                | Bookshop example                                                       |
| ------------------------------------- | ---------------------- | ---------------------------------------------------------------------- |
| Have we already done this exact work? | **Translation cache**  | Reuse the translated article on today's build.                         |
| Would a past translation fit here?    | **Translation memory** | Compare the heading with tomorrow's button before reusing the wording. |
| What wording should we use?           | **Glossary**           | Set “basket” → “cesto” as a preferred translation for `pt-PT`.         |

A **memory entry** pairs source text with its translation and the context
needed to judge whether it fits elsewhere. Translation memory is a planned
concept. The Astro cache does not search earlier articles for examples to
translate a new button.

## What Astro reuses today

Astro can reuse a staged file locally or fetch a translated file from
[Cloudflare R2](/concepts/r2-cache/). The file path and target locale identify
the article. A hash covers the source body, selected frontmatter values,
locale glossary, model and any relevant extraction settings.

Changing the model or a preferred translation changes that hash. Editing
`markdown.contextKeys` alone leaves it unchanged. See the
[cache key](/concepts/r2-cache/#cache-key) for the full list.

## Where to keep a correction

- **One Astro page:** Save a reviewed [file override](/concepts/overrides/).
  It takes priority over the cache.
- **One catalog message:** Edit the target value or save an
  [EmDash catalog override](/emdash/catalog-overrides/).
  [`translate-ui`](/cli/translate-ui/) fills empty values only.
- **A recurring expression:** Update the [glossary](/concepts/glossaries/).
  Review existing catalog values separately.

Keep editorial decisions in those places so clearing a temporary cache
cannot erase them.
