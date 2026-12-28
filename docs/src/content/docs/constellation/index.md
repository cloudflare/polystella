---
title: Constellation
description: Manage shared translation rules and publish a glossary for each content source.
aiGenerated: true
sidebar:
  label: Overview
---

Constellation lets editors share a preferred translation list across projects. For example, Bookshop can translate English “basket” as “cesto” in Portuguese (`pt-PT`) on both its website and its mobile app. The app can still have its own style rules.

**Availability:** `@cloudflare/polystella-constellation` is private and unavailable on npm. You need access to a running installation or a checkout containing the package.

1. [Set up Constellation](/constellation/setup/) or sign in to an existing workspace.
2. [Create Bookshop and its content sources](/constellation/projects/).
3. [Review and publish a glossary](/constellation/glossary/).
4. [Give a build or app access](/constellation/permissions/).

A build can download a published glossary bundle and run its own translations. To have Constellation translate content directly, [configure a model provider](/constellation/models/) and [send a translation request](/api/).
