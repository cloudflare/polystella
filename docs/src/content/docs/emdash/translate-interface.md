---
title: Translate interface text in EmDash
description: Correct a Portuguese label on a server-rendered page and move the reviewed translation into the deployed catalog.
aiGenerated: true
---

An Administrator can change a shared label without translating any book
entries. This example uses `books.reserve` from the
[EmDash quick start](/emdash/quick-start/). The Astro template must read
the key for the change to appear:

```astro
<button>{Astro.locals.t("books.reserve")}</button>
```

## Preview and apply a correction

1. Open **PolyStella → Catalog**, select `pt-PT` and search for
   `books.reserve`.
2. Choose **Edit** and enter “Reservar um exemplar na loja”. For an AI
   suggestion, select the key and choose **Generate selected**. Review
   the result and keep any placeholders from the source message.
3. Choose **Save changes**. Check the other saved overrides for `pt-PT`
   before turning on **Apply overrides**: it applies to the whole locale.
   If already enabled, saving can change the live site immediately.
4. Open a server-rendered Portuguese page and check the button. Other
   Worker instances can take up to 60 seconds to see the change, and
   cached HTML can last longer. Prerendered pages use deployed JSON.

## Keep the correction in the next release

Choose **Export JSON**. Review the whole file: it includes all overrides
for the locale. Update `src/i18n/pt-PT.json` in the project and deploy
through your usual process. Saving an override alone doesn't update that file.

Reload **Catalog** and check that the override now shows **Synced**.
**Clear synced overrides** removes all matching overrides for this locale.
If the change was temporary, clear just that override instead of exporting
it. See [catalog overrides](/emdash/catalog-overrides/) for conflicts,
caching and limits.
