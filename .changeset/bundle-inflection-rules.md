---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

A glossary bundle can carry `inflectionRules`. Core's bundle loader validates them and returns them on each `LoadedGlossary`; Astro, `translate-ui` and EmDash (through `loadGlossaryDefaults`) match terms with them. They sit between the built-in rules and the site's own `inflectionRules` (`glossaryInflectionRules` in EmDash), list by list, with a warning when the site replaces a list the bundle sets. The bundle log line now also names the content source.
