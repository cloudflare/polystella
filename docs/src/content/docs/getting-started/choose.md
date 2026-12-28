---
title: Choosing an integration
description: Decide where translation belongs in your publishing process and which components you need.
aiGenerated: true
---

Start with the system that publishes the result. A bookshop might build a help center from Markdown, edit promotions in a content management system and ship a mobile app with its own message catalog. Each can use PolyStella independently.

| What do you want to do?                                | Start here                                         | What stays under your control?                               |
| ------------------------------------------------------ | -------------------------------------------------- | ------------------------------------------------------------ |
| Translate articles as a static site builds             | [Astro quick start](/getting-started/quick-start/) | Source files, site structure and deployment                  |
| Translate just the navigation and buttons in Astro     | [Catalog-only mode](/concepts/mode-boundary/)      | Message keys, catalog files and routes                       |
| Let editors translate content from their dashboard     | [EmDash](/emdash/)                                 | Collections, publishing and who can edit                     |
| Translate text inside a custom service or script       | [Core](/core/)                                     | Model integration, persistence and how results reach readers |
| Share approved wording across sites                    | [Constellation](/constellation/)                   | Which projects inherit rules and who can publish changes     |
| Send a translation request to an existing installation | [Constellation API](/api/)                         | Content selection and how to handle the response             |

## Can I combine them?

Yes. Suppose the bookshop wants both its help center and app to translate “Order” as “Encomenda” in European Portuguese.
The team can publish that [preferred translation](/concepts/glossaries/) in Constellation. The site can fetch a glossary bundle and run its own translation. An app service can send its catalog to a configured Constellation installation.
The systems share wording while keeping separate publishing schedules.

For a single site, start with its own glossary. Astro and EmDash can run independently of Constellation.

## What should I try first?

Pick one target locale and a small input that includes a real constraint, such as a link or a `{{name}}` placeholder. Check the translation, then render it in your application. Confirm the link opens the right page or the greeting shows the reader's name.

See [how translation works](/concepts/translation/) for the steps between the input and that result.
