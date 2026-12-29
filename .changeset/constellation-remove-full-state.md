---
---

Constellation: import, export, keeping reviewed entries, pinning and model settings read only what they need, and `GET /api/state` is gone. A browser tab from before the update is told to reload when it next publishes or changes anything; saving to the draft still works. Scripts that write through the workspace routes need `?answer=overview`. An import of a custom format sees the shared lists and one project's entries, and runs again for another project it writes into. `/server` exports `ConstellationOverview` instead of `ConstellationState`. Private package; no package release.
