---
"@cloudflare/polystella-emdash": minor
---

The content-editor panel can translate only some blocks of a `blocks` field. A selected field such as **Layout** gets a caret that lists its source blocks, marks the ones the translation doesn't have yet as **new**, and translates only the picked ones. A picked block with no text, such as an image, is copied as it is. The other blocks stay as they are, including blocks added only to the translation and unsaved draft edits. `translate-content` and `translate-content/check` take an optional `blocks` map of field slug to block `_key`s. `translate-content/check` returns each block field's blocks, and when the selection is over one entry's limits, it returns `tooLarge` instead of failing, so an editor can pick fewer blocks.
