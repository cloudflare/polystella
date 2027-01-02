---
---

Constellation: people, model settings and prices, service accounts with their keys and identities, and signing in with passkeys are defined as operations and described in the internal `workspace-openapi.json` (0.3.0). Every route now comes from that one list. Refused registrations and sign-ins say why in `code`. Pinning a release while its project is deleted is refused, an admin who changes their own name sees it in the answer, and `movePins` that isn't a list and `ignoreCase` on a rule's marker are refused. The public `openapi.json` is unchanged. Private package; no package release.
