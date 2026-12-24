---
"@cloudflare/polystella-astro": patch
---

Two fixes for how the Astro package reads source files.

- Rewriting a file that starts with a byte order mark now keeps the mark and changes only the value being rewritten. Before, rewriting a front matter URL turned the closing `---` into `----`, rewriting a relative import in `.mdx` broke the statement, and `audit-mdx` could miss findings.
- Rewriting front matter URLs and reading front matter values in the Astro package no longer print a YAML warning, which quoted the file's own line in the log. Broken YAML is reported as before.

These fixes cover the Astro package's own reads and rewrites. Extracting and applying translations happens in Core, which this patch does not change.
