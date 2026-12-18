---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": patch
---

`translate-ui` reads context files: hints that tell the model what a catalog message means, for example `{ "editor": { "post": "Button: publish the draft now" } }`.

- The hints come from `catalog.contextFile` in `polystella.config.mjs` (relative to the project root; it must exist) or else from `<defaultLocale>.context.json` beside the source catalog, when present. The two are never merged. Keys are nested or dotted, like the catalog, and only keys that need a hint are listed.
- A missing configured file, invalid JSON or a non-string value stops `translate-ui` with exit 1 before it changes any file or calls the model, naming the file and the key. Hints for keys with no source message are warned about.
- Editing a hint keeps every filled translation. Clear a target value and rerun `translate-ui` to translate it again with the new hint.
- A context file is never a locale. `catalogAstro()` now bundles only the declared `<locale>.json` files instead of every JSON file in the catalog directory, and the default `i18nLoader()` pattern (`DEFAULT_CATALOG_PATTERN`) is now `**/!(*.context).json`, so `*.context.json` files are not loaded as entries.
- `polystella()` and `polystellaEmdash()` accept `catalog.contextFile` and ignore it, so a shared `catalog` block still validates.
