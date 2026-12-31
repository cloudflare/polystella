---
"@cloudflare/polystella-core": minor
---

A translation can stop between two provider calls and go on later, also in another process, without repeating calls or losing accepted text.

- New options on `translateSegments`, `translateCatalogEntries` and `translateUiStringsForLocale`. `onCheckpoint` gets a plain JSON checkpoint before each provider call and after each answer, once more at the end when a `validator` judged the last answer, and is waited for; throw from it to stop. `continueFrom` goes on from a saved one, with the same requests, results and limit on calls as an uninterrupted translation.
- A call whose answer was lost in a crash shows as `unanswered`. It counts toward the limit unless you pass `countLostAnswer: false`, and stays marked in the checkpoint either way.
- A `deadline` that already passed, with `continueFrom` and `partialResults`, returns what was accepted without another call.
- A checkpoint that is damaged, of another version or from another input or other options throws the new `CheckpointError` before any provider call.
- A checkpoint holds translated text, but no key, prompt or provider error text.
- Exported types: `CheckpointOptions`, `TranslationCheckpoint`, `EndedCall`, `CheckpointCall` and `CheckpointFailure`.
- Without the new options, nothing changes.
