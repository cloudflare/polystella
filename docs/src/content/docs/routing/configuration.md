---
title: Route configuration
description: Choose which Astro pages get locale-prefixed URLs and include styles on those pages.
aiGenerated: true
---

## `routes`

Add the source pages you want to localize to `polystella.config.mjs`.
The default is an empty list. For the [bookshop](/getting-started/quick-start/),
`src/pages/books.astro` serves `/books/` and a generated
[route shim](/routing/shims/) serves `/pt-PT/books/`.

```js
export default {
  routes: ["src/pages/books.astro", { source: "src/pages/books/*.astro", imports: ["src/styles/book.css"] }],
  routesImports: ["src/styles/global.css"],
};
```

Use a project-relative path, a glob, or an object with `source` and
`imports`. This example assumes the listed stylesheets exist. Omit the
imports if your pages don't need them.

Globs skip `404.astro` and paths with a segment starting with `_`.
If multiple patterns match a page, the first match determines its
imports. Put more specific rules first.

## `routesImports`

`routesImports` adds imports to every shim. A route's `imports` adds
extras for that page. PolyStella combines them in that order and
removes duplicates.

## Why import paths look strange

Write paths relative to the **project root**. PolyStella calculates
relative imports from the generated file under
`<cacheDir>/polystella-shims/`. The number of directories under
`src/pages/` doesn't affect the paths you configure.

## What's NOT a `routes` entry

Use `include` to select content files such as `books/atlantic.md`.
Use `routes` to select the `.astro` templates that display them.
Leave out pages that should exist only in the default locale and
pages where you already manage the localized route yourself.

## When the shim breaks

Check the build log for `injected localized route`. For a dynamic page,
check the source `getStaticPaths()` result for the missing slug. For an
import error, inspect `<cacheDir>/polystella-shims/route-N.astro` and
fix the path in your configuration. The next build replaces the shim.
