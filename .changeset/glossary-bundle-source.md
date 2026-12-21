---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": minor
"@cloudflare/polystella-emdash": minor
---

Add a `glossary.bundle: { url, headers }` source that fetches one JSON document with every locale's glossary in a single HTTPS request, such as a Constellation release bundle authenticated with Cloudflare Access service-token headers. Each locale under `locales` is validated and hashed like a YAML glossary file, so a change to one locale re-translates only that locale. The optional `project` (or, in older bundles, `site`) and `release` fields appear in one log line, and a configured locale missing from the bundle logs a warning and translates without a glossary. It works in Astro builds, `translate-ui`, and EmDash's `loadGlossaryDefaults`. Core now exports `GlossaryBundle`, `parseGlossaryBundle`, and `validateGlossary` from its portable root, so bundle producers can share the schema without Node.js. Bundle entries use the same fields as YAML glossaries (`ignoreCase`, `inflections`, lists of wordings); inflection rules and `matchInflections` stay in the site config.
