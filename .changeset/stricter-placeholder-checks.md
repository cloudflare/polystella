---
"@cloudflare/polystella-core": minor
---

Catalog translation checks now catch more broken placeholders. A placeholder must appear as many times as in the source (in any order), and `%{name}` and numbered tags such as `<0>…</0>` and `<1/>` must be kept, with tags paired and nested as in the source. Extra plural branches the target language needs still pass, and prose such as `100%`, `{braces}` or `a < b` is still plain text. `translate-ui` retries only the failing strings with what was wrong, `check-ui` reports existing translations that break these rules, the Astro build warns about them, and EmDash rejects catalog overrides that break them.
