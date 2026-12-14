---
---

Constellation can run on any server with Node 24: `polystella-constellation init --target node` writes an app on a SQLite file and files on disk, served by the new `nodeHandler()` from `/node`. A built-in passkey sign-in, `passkeys()` from `/server`, signs people in without an external service: the first admin sets up from the app, everyone else joins through single-use sign-in links. Not published yet.
