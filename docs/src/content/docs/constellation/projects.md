---
title: Projects and content sources
description: Set Bookshop’s languages, choose translation defaults and fetch a published bundle.
aiGenerated: true
---

A **project** groups related content, translation settings and access. A **content source** has its own glossary bundle, release numbers and optional pin. Start with one source unless you need separate settings or releases.

## Create Bookshop

1. In **Projects & releases**, choose **Add project**. Name it `Bookshop` and use `bookshop` as its ID.
2. Set the source locale to `en-GB` and add `pt-PT` as a target locale.
3. Use the built-in `default` source for the website. Choose `text` for checkout messages.
4. Save and publish the project, or [request approval](/constellation/glossary/). Publishing project settings requires a grant covering the whole project and all locales.

For mobile UI messages, add a source with ID `mobile`, format `catalog` and message syntax `polystella` or `icu`. Leave its locale selection inherited to include future project locales, or select a subset. API callers can override content defaults per request.

Project and source IDs accept up to 100 letters, digits, hyphens or underscores. Choose stable IDs: deleting a published source retires its ID in that project and removes its entries. The `default` source always stays.

## Fetch a bundle

After [publishing an entry](/constellation/glossary/), set `CONSTELLATION_READ_KEY` to a [service account key](/constellation/permissions/) with `glossary:read` for `bookshop/default` and all locales.

```sh
curl --fail-with-body http://localhost:8787/api/v1/glossaries/bookshop/default \
  -H "Authorization: Bearer $CONSTELLATION_READ_KEY"
```

Check `release` and `locales.pt-PT` in the JSON. The URL serves the pinned release if one exists, otherwise the latest. Use `/api/v1/glossaries/bookshop/default/releases/1` to fetch release 1 explicitly. A `404` can mean the source has no release yet, the IDs are wrong or the account lacks read access.
