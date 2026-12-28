---
title: Permissions and service accounts
description: Give editors publishing rights and issue separate credentials for translations and builds.
aiGenerated: true
---

## Give a person publishing rights

Admins manage people in **People**. With passkey sign-in, send the person a one-use sign-in link. It expires after seven days. Give a Portuguese reviewer a publish grant for project `bookshop`, source `default`, locale `pt-PT` to approve website glossary changes in Portuguese.

Each `*` broadens a grant. Source `*` covers the project itself and every source. To publish Bookshop's project settings, grant `bookshop` / `*` / `*`. Approval requires the same rights as publishing.

## Connect a service

In **Projects & releases → Service accounts**, an admin can create a separate account per integration. For a checkout app, grant `translate` on `bookshop` / `default` / `pt-PT`. Pick permissions according to what each caller needs:

| Permission       | Use                                                                                                                   |
| ---------------- | --------------------------------------------------------------------------------------------------------------------- |
| `translate`      | [Translate content](/api/) for the granted targets.                                                                   |
| `glossary:read`  | [Download a bundle](/constellation/projects/#fetch-a-bundle). Locale must be `*` because bundles contain all locales. |
| `glossary:draft` | Submit glossary changes for human approval. They stay separate from the team draft.                                   |
| `usage:read`     | Reserved for usage reports. Requires locale `*`.                                                                      |

Add a named API key, optionally with an expiry. Copy the `cst_` key when shown and store it in your service's secret store. Send it as `Authorization: Bearer <key>` over HTTPS outside local development. Keep it out of browser code.

Service accounts cannot approve, publish or edit model settings. Grant `translate` only to trusted callers: requests can incur provider charges and reveal preferred terms through translated content.

To rotate a key, add its replacement, update callers and check the old key's last use before revoking it. Last use updates at most once a minute.
