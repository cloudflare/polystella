---
---

Constellation's app no longer works out itself what a publish, an approval or a project change does: it shows the server's answer. `POST /api/publish` now needs the `fingerprint` of a preview from `POST /api/preview`, so scripts that publish have to ask for one first. Reload tabs that were open during the update. Private package; no package release.
