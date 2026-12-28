---
title: Translate content in EmDash
description: Enable a collection, create a Portuguese draft and update selected fields without retranslating the whole book.
aiGenerated: true
---

This example assumes the [EmDash plugin](/emdash/quick-start/) is installed
and your **Books** collection has a saved English entry with a title and
description. The deployment defines the source locale.

## Enable the collection once

As an Administrator, open **PolyStella → Settings → Collections**. Enable
**Books**, select **Title** and **Description**, then **Save collections**.
Collections start disabled. If a field is missing, check that the collection
schema marks it translatable and uses a [supported type](/emdash/admin-ui/#collections).

## Create a Portuguese draft

1. As an Editor or Administrator, save the English book. PolyStella reads
   the latest saved source values.
2. Open the PolyStella panel on that English entry. Choose `pt-PT` and
   select the fields to translate. If Portuguese already exists, open
   that translation instead.
3. Choose the **Create** button that names the Portuguese draft. The new draft copies the source entry and
   slug, replacing the selected fields with translations. Check the
   remaining fields for English text.
4. Open the draft if it didn't open automatically. Preview it, check
   names and same-page links, then publish through EmDash when ready.

## Update just the description

Save the revised English description first. In the **Portuguese** entry,
select only **Description** and choose **Translate 1 field**. Check that
the reviewed Portuguese title is unchanged.

On supported EmDash versions, the panel fills the open form. Autosave
can save changes within seconds. SEO values save immediately; see
[SEO settings](/emdash/admin-ui/#translation-settings) before working on
published entries. Selecting an entire repeater replaces its rows from the
source, including additions and removals.

## Translate several books

Open **PolyStella → Batch translation**, select **Books**, choose entries
and select `pt-PT`. Leave **Update existing translations** and **Publish
translations immediately** off to create only missing drafts. Start the
run in the new tab and keep it open until it finishes. If your deployment
offers **Server queue**, queued jobs can continue after you close the tab.
Review each result before [retrying failures](/emdash/admin-ui/#batch-translation).
