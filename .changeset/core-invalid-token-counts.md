---
"@cloudflare/polystella-core": patch
---

Token counts that aren't a finite number of 0 or more, such as `NaN` from your own translator, no longer spoil the usage totals and cost estimate. A call with an invalid input or output count is now counted as one without token counts, and an invalid cached or reasoning count is counted as 0. The built-in Workers AI and Anthropic connections now leave negative counts out of what they report too.
