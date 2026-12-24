---
"@cloudflare/polystella-core": patch
---

Refuse a YAML map with two keys that become the same name once read, such as `1` and `"1"`, or `~` and `""`, and name the line. One of the two values used to go missing from the translated file without an error.

This covers YAML files, glossary files and the frontmatter of Markdown whose fields are translated. A build with such a file now stops until one of the keys is renamed.
