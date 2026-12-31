---
---

Constellation: every read of the web app is defined as an operation and described in an internal OpenAPI document, `workspace-openapi.json`, which nothing serves. Two deliberate changes: `GET /api/state`, which only told a page from before an update to reload, is gone, so it answers like any unknown path; and the public `openapi.json` (1.2.1) no longer keeps its old key order or two `propertyNames` rules that refused nothing, so every schema in it is written one way. Its meaning is the same. Private package; no package release.
