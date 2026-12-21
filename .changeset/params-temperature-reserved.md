---
"@cloudflare/polystella-emdash": patch
"@cloudflare/polystella-astro": patch
---

Workers AI `params` can no longer set `temperature`: EmDash's `models.params` and `models.reasoningInput`, and `provider.params` in `polystella.config.mjs`, now reject it when the config loads. Each host gets its own `temperature` option instead.
