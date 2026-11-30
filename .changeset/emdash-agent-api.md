---
"@cloudflare/polystella-emdash": minor
---

Adds programmatic access to the EmDash plugin. Ten MCP tools join EmDash's own MCP server once an administrator enables them: batch jobs, catalog status and export, collection policy and a text translator. They create missing translations as drafts; publishing and updating existing translations need two new Translation settings switches (off by default) and a confirmation. `@cloudflare/polystella-emdash/api` is a typed REST client, and an OpenAPI 3.1 document is available as `@cloudflare/polystella-emdash/openapi.json`, `createOpenApiDocument()` and the private `openapi` route. `batch/jobs`, `batch/results`, `catalog`, `catalog/export` and `policy` now also accept `POST`. Adds a `zod` dependency. The `emdash` and `@emdash-cms/admin` peer ranges now start at `^1.6.0`. An agent skill for the MCP tools and REST API ships at `dist/skills/polystella-emdash-agent/SKILL.md`.
