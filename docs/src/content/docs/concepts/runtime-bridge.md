---
title: The Astro runtime bridge
description: How custom loaders translate entries that arrive during Astro content sync.
aiGenerated: true
---

If the bookshop stores its articles as Markdown files, PolyStella can
read them during [Astro setup](/concepts/how-it-works/). If a custom
loader fetches the articles from a CMS, the text arrives later, during
content sync.

The **runtime bridge** makes the translators, glossary and cache settings
from setup available to those loaders during the build. To use it, wrap
your loader with [`polystellaLoader`](/adapters/custom-loader/).

## The flow

1. **Setup:** At `astro:config:setup`, PolyStella prepares the translators
   for each target locale and shares them through the bridge.
2. **Content sync:** The wrapped loader fetches the English entries.
   Each locale's collection uses the bridge to translate the selected
   fields and stores its own entries.
3. **Rendering:** [`Astro.locals.getLocalizedEntry("help", "returns")`](/runtime-api/locals/)
   reads the article for the current locale. The page template works the
   same way for files and CMS entries.

The build report includes results for both kinds of content.

## Why a global

The bridge lives on `globalThis` so it survives Vite module reloads.
Run concurrent Astro builds in separate Node processes so each build
uses its own settings.
