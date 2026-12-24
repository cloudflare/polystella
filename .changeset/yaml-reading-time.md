---
"@cloudflare/polystella-core": patch
---

Read YAML with many keys or aliases in time that grows with the file. A map with 40,000 keys took 7 seconds and now takes 0.2; 57 KB of aliases to empty lists took 2.4 seconds and now takes 0.02.

This covers YAML files, Markdown frontmatter and glossary files that Core reads. Values and errors stay the same, so segments, output and cache keys don't change. Two kinds of file that used to take many seconds now throw instead: one with thousands of anchors beside thousands of keys that are lists or maps, and one whose value holds thousands of aliases to itself.
