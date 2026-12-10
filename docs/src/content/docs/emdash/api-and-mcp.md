---
title: API and MCP
description: Drive PolyStella on an EmDash site from AI agents over MCP, and from CI or services over REST and OpenAPI.
aiGenerated: true
sidebar:
  label: API and MCP
---

The EmDash plugin has two programmatic surfaces on the same site:

| Surface | For                         | How it authenticates                                    |
| ------- | --------------------------- | ------------------------------------------------------- |
| MCP     | AI agents (Claude, Codex …) | EmDash's MCP server, token scope `mcp:tools:polystella` |
| REST    | CI, scripts, other services | Bearer token with the `admin` scope                     |

Both use an EmDash personal access token (`ec_pat_…`) created in the admin.
The token's user needs the role the route asks for: Administrator for
everything except `collection_policy`, which needs Editor.

## MCP

The tools join the tools EmDash already serves at `/_emdash/api/mcp`. An
administrator enables them in **Plugins → PolyStella → Enable plugin MCP
tools**, or by script:

```sh
curl -X PUT https://example.com/_emdash/api/admin/plugins/polystella/mcp \
  -H "Content-Type: application/json" -H "X-EmDash-Request: 1" --cookie "…session…" \
  -d '{"enabled": true}'
```

EmDash hides the tools again whenever their definitions change, so enable them
again after upgrading PolyStella. Call `tools/list` for the exact schemas.
Names are prefixed `polystella__`.

| Tool                            | What it does                                                                                                                                                                                                                               |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `batch_jobs`                    | The ten most recent batch jobs with status, counts and token cost.                                                                                                                                                                         |
| `batch_results`                 | One page of a job's per-entry results, optionally only one outcome.                                                                                                                                                                        |
| `batch_check`                   | Before a job, check up to 50 source entries without calling the model: unknown ids, block types copied untranslated, same-page links.                                                                                                      |
| `batch_start`                   | Queue a job that **creates missing translations as drafts**. Nothing is published or overwritten.                                                                                                                                          |
| `batch_start_publish_or_update` | Like `batch_start`, plus `publish` and `updateExisting`. Marked destructive; see below.                                                                                                                                                    |
| `batch_cancel`                  | Cancel a running job. Saved translations stay. A finished or cancelled job is refused.                                                                                                                                                     |
| `batch_retry`                   | Start a new job for the failed or never-run rows of a job.                                                                                                                                                                                 |
| `catalog_status`                | One page of a locale's UI strings, filtered to untranslated or overridden keys or one group, with counts.                                                                                                                                  |
| `catalog_export`                | The deterministic catalog JSON to commit to the repository.                                                                                                                                                                                |
| `collection_policy`             | Whether a collection is enabled, its fields and target locales.                                                                                                                                                                            |
| `translate_text`                | Translate free text with the site's glossary. Saves nothing.                                                                                                                                                                               |
| `translate_entry`               | Check, create, or update one entry's translation: whole fields, picked blocks or Portable Text sections, `seo.title`/`seo.description`, and `publish`. Marked destructive; `publish` and `updateDraft` need their switch and confirmation. |

The agent cannot change settings, collection policy, models, providers or
locales. Those stay with administrators and deployment configuration. Batch
jobs use the configured model; `translate_text` may pick any model the
deployment allows.

### Publishing and overwriting

`publish` makes translations live without review and `updateExisting`
replaces existing translation text, so agents need two things:

1. **An administrator's switch.** Translation settings has **Let agents
   publish translations and translate SEO text** and **Let agents update
   existing translations**, both off by default. With a switch off, the call is
   refused.
2. **A confirmation.** The first call returns `started: false`, a plain
   description of what would happen, and a `confirm` value. Repeat the same
   call with that value to start the job. A different argument, or a
   different user, needs a new plan.

The confirmation guards against mistakes and gives the agent a plan to show
you. The switches are the control against a misled agent. MCP clients also
prompt on the destructive tool.

`batch_retry` follows the same switches: it refuses a job that publishes or
updates existing translations unless the matching switch is on. It has no
confirmation step, because it repeats a job someone already started.

`translate_entry` uses the same two controls. Its `publish: true` and its
`action: "updateDraft"` each need their switch and a `confirm` round-trip, and
`seo.title` / `seo.description` need the publish switch too. SEO text is refused
on published and scheduled entries because EmDash applies it as soon as it is
saved.

## REST

Every operation is a `POST` with a JSON body to
`/_emdash/api/plugins/polystella/<route>`. The read-only routes
(`batch/jobs`, `batch/results`, `catalog`, `catalog/export`, `policy`) also
answer `GET` with a query string. Responses use EmDash's
`{ "success": true, "data": … }` envelope.

REST is admin-equivalent: the switches and the confirmation above guard the
MCP tools only, because a model chooses their arguments. `batch/start`
accepts `publish`, `updateExisting` and job `settings` directly.

```ts
import { createPolystellaClient } from "@cloudflare/polystella-emdash/api";

const polystella = createPolystellaClient({
  baseUrl: "https://example.com",
  token: process.env.EMDASH_TOKEN ?? "",
});

const job = await polystella.startBatchJob({ collection: "posts", locales: ["pt-BR"] });
const { jobs } = await polystella.listBatchJobs();
```

A refused call throws `PolystellaApiError` with `status` and EmDash's `code`.
Every method takes an optional last argument `{ signal }`, for example
`{ signal: AbortSignal.timeout(30_000) }`.
The client uses only standard `fetch`, so it also runs in Workers.

Batch jobs need the `batchQueueBinding` option; without it `batch/start`
answers 400.

## OpenAPI

The same Zod schemas that define the MCP tools produce an OpenAPI 3.1
document for the REST contract, three ways:

- `@cloudflare/polystella-emdash/openapi.json`, written at build time.
- `createOpenApiDocument()` from `@cloudflare/polystella-emdash/openapi`.
- `GET /_emdash/api/plugins/polystella/openapi` on the site, with `servers`
  set to the site's origin. It needs a token with the `admin` scope.

## Agent skill

A skill that coaches agents through setup, the workflows, the publish
confirmation and errors ships with the package at
`node_modules/@cloudflare/polystella-emdash/dist/skills/polystella-emdash-agent/SKILL.md`,
and lives in the repository at
[`skills/polystella-emdash-agent`](https://github.com/cloudflare/polystella/tree/main/skills/polystella-emdash-agent).
Copy it into your agent's skills directory.
