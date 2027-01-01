---
---

Constellation: importing, drafting, previewing, publishing, approval requests, pinning and keeping flagged entries are defined as operations and described in the internal `workspace-openapi.json` (0.2.0). Every refused save now says why in `code`, also for people, service accounts, model settings and prices. Saves no longer need `?answer=overview`. A save that went through before its answer failed answers `500` instead of `507`, which says that nothing was saved. The public `openapi.json` is unchanged. Private package; no package release.
