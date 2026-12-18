---
"@cloudflare/polystella-core": minor
"@cloudflare/polystella-astro": patch
"@cloudflare/polystella-emdash": patch
---

Send each Workers AI model the request its schema documents, and read whichever reply shape comes back, over HTTP and the binding.

- DeepSeek (`@cf/deepseek-ai/deepseek-v*`) gets `max_completion_tokens` instead of the deprecated `max_tokens`, and `reasoning_effort: "none"` unless `params` or the EmDash admin's thinking choice set an effort or turn thinking on.
- Every other model, GPT OSS, GLM and Llama included, keeps the same `messages` and `max_tokens` request as before, byte for byte.
- Replies are read by their shape: a chat completion, `{ response }`, or Responses-style `output` items, where the `message` item is found wherever it sits, reasoning items are skipped, and usage is reported.
- A Responses-style reply stopped at the limit (`incomplete_details.reason: "max_output_tokens"`) throws `OutputExhaustedError`, so it is split into smaller requests like any cut-off reply.
- A binding that returns a stream, or any other result that isn't JSON, now fails with a clear error instead of becoming the text `{}`.
- `params` can no longer set `response_format` or `guided_json`. PolyStella's prompt asks for marker lines, so a JSON schema would only break replies.
- `WorkersAIInput.max_tokens` is now optional, because DeepSeek requests carry `max_completion_tokens` instead.
- EmDash's debug trace and the code-default thinking shown in Translation settings now show DeepSeek's default as sent.
