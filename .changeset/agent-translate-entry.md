---
"@cloudflare/polystella-emdash": minor
---

Add single-entry translation to the EmDash agent API:

- New REST route `POST /_emdash/api/plugins/polystella/translate-entry`, OpenAPI operation `translateEntry`, and `client.translateEntry()` method in `@cloudflare/polystella-emdash/api`.
- New MCP tool `polystella__translate_entry` (`agent/translate-entry`) with `action: "check"` (dry-run with block summaries and fit check), `action: "createDraft"` (missing locale drafts only), and guarded `action: "updateDraft"` (whole fields or picked top-level blocks merged into existing drafts with optimistic `_rev` locking).
- `translate_entry` can also translate `seo.title` / `seo.description` into the SEO panel and publish the saved translation with `publish: true`. SEO text is refused on published and scheduled entries because EmDash applies it immediately.
- **Let agents publish translations** now also covers SEO text and single-entry publishing for MCP callers; `publish` and `updateDraft` both need the matching administrator switch and a confirmation round-trip.
- Because the MCP tool definitions changed, EmDash hides plugin MCP tools until an administrator enables them again in **Plugins → PolyStella**.
