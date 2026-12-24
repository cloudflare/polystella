---
"@cloudflare/polystella-core": patch
---

Translate Markdown and MDX texts with a web or email address right after punctuation, such as `Say "www.example.com" now` or `访问：www.example.com`. Such a paragraph, heading or table cell used to be left in the source language without an error.

This affects EmDash, and Astro projects set to the `remark` Markdown parser or with MDX files that only `remark` can read. Astro's default parser always found these texts.

Cache keys don't change, so a page that was stored with such a text untranslated keeps it until its text, glossary or model changes.
