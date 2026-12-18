---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": patch
"@cloudflare/polystella-emdash": patch
---

Talk to each Workers AI model family in the request format it uses, over HTTP and the binding.

- GPT OSS (`@cf/openai/gpt-oss-*`) gets a Responses-format request: the messages as `input`, with `max_output_tokens`, and a `reasoning_effort` choice sent as `reasoning.effort`. Its reply's `message` item is read wherever it sits among the `output` items, reasoning items are skipped, and usage is reported.
- DeepSeek (`@cf/deepseek-ai/deepseek-v*`) gets `max_completion_tokens` and `reasoning_effort: "none"`, unless `params` or the EmDash admin's thinking choice set an effort or turn thinking on.
- Every other model, GLM and Llama included, keeps the same `messages` and `max_tokens` request as before, byte for byte.
- A Responses-format reply stopped at the limit (`incomplete_details.reason: "max_output_tokens"`) throws `OutputExhaustedError`, so it is split into smaller requests like any cut-off reply.
- A binding that returns a stream, or any other result that isn't JSON, now fails with a clear error instead of becoming the text `{}`.
- `params` can no longer set `input`, `max_output_tokens`, `response_format` or `guided_json`. PolyStella's prompt asks for marker lines, so a JSON schema would only break replies.
- `WorkersAIInput` now lists each family's fields, so `messages` and `max_tokens` are optional. Code that reads them from a binding callback's input should handle the other formats.
- EmDash's debug trace and the code-default thinking shown in Translation settings now show these family defaults as sent.
