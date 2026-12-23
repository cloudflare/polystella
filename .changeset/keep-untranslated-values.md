---
"@cloudflare/polystella-core": patch
---

Fix cases where a translation lost or changed text without an error, or file content reached the log.

- **TOML dates and times** stay what they were. `1979-05-27` no longer becomes `1979-05-27T00:00:00.000Z`; the same goes for times and local date-times.
- **YAML files, Markdown frontmatter and glossary files** read by Core no longer have their own lines printed as a warning, for example when they use an unknown tag. Broken YAML still throws.
- **Frontmatter fields** named like a list item, such as `tags[0]`, get their own translation instead of overwriting an item of `tags`. Field names containing `@` can be translated too.
- **Model replies** keep a line such as `@@ -1,3 +1,3 @@`, and the text after it, when the source text has one. Before, everything after that line was dropped and the rest counted as a success. Segments a model invents are still ignored, on purpose. Where the source text has such lines itself, a reply with more of them than the source counts as incomplete, unless the extra ones only close the answer.
- **A segment answered twice with different text**, such as a draft and then a final answer, makes the reply count as incomplete instead of silently keeping the last one. That can cost an extra call within the same retry limit. `parseResponse` rejects such a reply too.
- **Markdown and MDX files that start with a byte order mark** are translated at the right places, and the mark stays.

Astro's own frontmatter code is not part of this fix: it can still print the YAML warning, and rewriting a frontmatter URL can still break a file that starts with a byte order mark.

Cache keys don't change, so pages already in the cache keep their old output until they are translated again.
