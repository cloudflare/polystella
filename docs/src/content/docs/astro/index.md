---
title: PolyStella for Astro
description: Choose how to translate pages, content collections and interface text in an Astro project.
aiGenerated: true
sidebar:
  label: Overview
---

Use `@cloudflare/polystella-astro` when your site reads content from files
or Astro loaders. A bookshop might keep a review in Markdown and its
“Browse books” link in a JSON catalog. One Astro page can use both.

**[Start with a bilingual bookshop page](/getting-started/quick-start/)** using
two local files. You can try it without a provider account.

| I want to…                                         | Start here                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------- |
| Check compatibility or replace the retired package | [Install](/getting-started/install/)                                             |
| Translate a book description and its title         | [Translate content](/astro/translate-content/)                                   |
| Add a button or a message with a placeholder       | [Translate interface text](/astro/translate-interface/)                          |
| Use only catalogs and keep my existing routes      | [Catalog-only mode](/concepts/mode-boundary/)                                    |
| Translate entries fetched from an API              | [Custom loaders](/adapters/custom-loader/)                                       |
| Serve a page at `/pt-PT/books/`                    | [Configure routes](/routing/configuration/)                                      |
| Use translations in a template or React island     | [Astro.locals](/runtime-api/locals/) or [React hooks](/runtime-api/react-hooks/) |
| Keep a reviewed translation                        | [Content overrides](/concepts/overrides/)                                        |
| Reuse translations between builds                  | [R2 cache](/concepts/r2-cache/) and [CI](/operations/ci/)                        |
| Find out why a page still shows English            | [Missing translations](/troubleshooting/missing-translations/)                   |

If editors manage the books in EmDash, start with the
[EmDash plugin](/emdash/). Its companion Astro integration reads the site's
catalogs and editor overrides.
