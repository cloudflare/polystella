---
title: Roadmap
description: How PolyStella is developing beyond individual translation requests.
aiGenerated: true
---

For functionality you can use in a particular version, see [capabilities and compatibility](/reference/compatibility/). The directions below have no promised release date.

## Longer translation workloads

A short request works well for a handful of labels. A large catalog translated into many locales may take longer than a client can keep a connection open. The plan is to let applications submit work, check progress, cancel and retry unfinished translations. The [API guide](/api/) covers requests supported in the current source.

## A client for applications

A typed client would let application developers work with translation requests and results without implementing each HTTP call themselves. Until a client is released, use the API contract supported by your installation.

## Reuse and review

We are exploring how teams could review translations across revisions and reuse previously approved wording. This requires decisions about ownership, retention and when an earlier translation is still appropriate. [Caching and reuse](/concepts/reuse/) explains the difference between skipping identical work and using editorial history.

## Share a use case

[Open an issue](https://github.com/cloudflare/polystella/issues) with the format, publishing workflow and outcome you need. Include a small example with fictional content.
