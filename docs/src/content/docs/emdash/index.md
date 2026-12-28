---
title: PolyStella for EmDash
description: Set up the EmDash plugin, translate saved entries, review drafts and update interface text.
aiGenerated: true
sidebar:
  label: Overview
---

Use `@cloudflare/polystella-emdash` to translate content where editors
already work. A bookshop editor can create a Portuguese draft from an
English book entry. An administrator can change a button label across
the site from **Catalog**.

## Install

Follow the [EmDash quick start](/emdash/quick-start/) to check peer
versions, install the plugin and test a translation in the sandbox.

## Setup

Choose the task that matches your role:

| I want to…                                          | Start here                                               |
| --------------------------------------------------- | -------------------------------------------------------- |
| Configure locales, models or glossaries             | [Deployment configuration](/emdash/configuration/)       |
| Enable a collection and choose fields               | [Collections](/emdash/admin-ui/#collections)             |
| Create a draft or update one field                  | [Translate content](/emdash/translate-content/)          |
| Translate many books together                       | [Batch translation](/emdash/admin-ui/#batch-translation) |
| Correct a button label and keep the change          | [Translate interface text](/emdash/translate-interface/) |
| Display labels and AI translation flags on the site | [Astro integration](/emdash/astro-integration/)          |
| Automate translations                               | [REST and MCP](/emdash/api-and-mcp/)                     |
| Check repository catalogs                           | [EmDash CLI](/emdash/cli/)                               |

## Architecture: who owns what

The deployment sets the provider, credentials, source and target locales,
catalogs, allowed models and glossary defaults. Administrators enable
collections and fields, choose among allowed models and adjust translation
instructions. Editors work with those fields in the content editor.

## What the plugin installs

The **PolyStella** group contains **Settings**, **Catalog** and **Batch
translation**. The plugin also adds a panel to the content editor.
Its companion Astro integration provides `Astro.locals.t` and
`Astro.locals.lhref`. The package includes the three catalog CLI commands;
use the [Astro integration](/astro/) for file-based content translation.
