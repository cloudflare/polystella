---
"@cloudflare/polystella-astro": patch
---

Two fixes for how the Astro package reads source files.

- A file that starts with a byte order mark keeps it, and only the value being rewritten changes. Before, rewriting a front matter URL turned the closing `---` into `----`, rewriting a relative import in `.mdx` broke the statement, and `audit-mdx` could miss findings.
- A YAML warning about front matter is no longer printed, because it quoted the file's own line in the log. Broken YAML is reported as before.
