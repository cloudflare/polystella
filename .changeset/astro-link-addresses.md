---
"@cloudflare/polystella-astro": patch
---

Fix internal links in translated Markdown that did not point to the translated page.

- A link with an image or square brackets in its text, such as `[![logo](/logo.png)](/docs)` or `[a [b] c](/docs)`, now gets the locale prefix on its own address. Before, the image address got the prefix, or nothing changed.
- An address in angle brackets, such as `[guide](</docs/a b>)`, stays a working link, and an external one is left alone.
- A line break between `(` and the address no longer stops the rewrite.
- `noPrefixUrls` now matches the whole of an address that has parentheses.

**Pages you already built:** an unchanged page is not written again on the next build, so it keeps its old links. Delete `.astro/i18n-staging` once (also in any CI cache that keeps it), then build with your AI provider configured (a build without one does not write translated pages). Translations in your R2 cache are reused. Any translation that is not there, or all of them if you run without R2, is made again by the AI provider. Override files are fixed on the next build without this step.
