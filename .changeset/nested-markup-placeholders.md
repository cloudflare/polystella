---
"@cloudflare/polystella-core": patch
---

Keep the title, label and address of a Markdown link that holds code or an escape, such as `[the option][the \`foo\` option]`. The translation used to come back with a stray placeholder like `{{ps_2}}` in it. A text with an escaped backtick no longer breaks either.

What the model gets changes only for texts with an escaped backtick. Cache keys don't change, so a page that was stored with a stray placeholder keeps it until its text, glossary or model changes.
