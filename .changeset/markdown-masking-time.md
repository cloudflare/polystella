---
"@cloudflare/polystella-core": patch
---

Prepare Markdown for translation in time that grows with the text. An 80 KB paragraph of `**` or backticks that nothing closes took up to 4.5 seconds and now takes about 0.02, and thousands of nested tags no longer overflow the stack.

What the model gets changes in two cases only: a run of backticks that nothing closes stays as it is written, where it used to hide the start of the next code span, and emphasis nested more than ten deep is sent as it is. Segments, output and cache keys don't change.
