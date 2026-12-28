---
---

Constellation: the time limit of a translation request now starts before the sign-in and covers everything before the first model call. A request that runs out of time there gets a `504` without `results`, and nothing is sent to a model afterwards. The API document is version 1.2.0, and the home page of the API reference now shows that version. Private package; no package release.
