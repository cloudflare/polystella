---
---

Add end-to-end engine checks that run the same offline workflows on Node and in workerd, over Workers AI with a fake fetch, streamed replies included. They cover a mixed catalog with hints from a context file, a host validator and a fallback chain; nested JSON fields with a reply cut off at the output token limit; and document segments that keep failing the glossary check, with and without a fallback chain and partial results. They check the output, what each prompt carried, the call count against `maxRetries + 1`, outcomes and usage. Also adds catalog CLI checks for a corrective resend and a provider failure, and checks of the default retry budget in Astro and in EmDash catalog fill. Tests only; no package release.
