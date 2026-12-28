import { readFile, writeFile } from "node:fs/promises";

const source = await readFile(new URL("../../UBIQUITOUS_LANGUAGE.md", import.meta.url), "utf8");
const page = new URL("../src/content/docs/getting-started/vocabulary.md", import.meta.url);
const body = source
  .replace(/^# .+\r?\n\r?\n/, "")
  .replace(/^## Contributor references\r?\n[\s\S]*/m, "")
  .trimEnd()
  .replaceAll("](./", "](https://github.com/cloudflare/polystella/blob/main/");
if (/^# /m.test(body)) throw new Error("Nimbus supplies the vocabulary page title. Use ## for sections.");

await writeFile(
  page,
  `---
title: Key concepts and vocabulary
description: Learn how PolyStella organizes content, applies glossary rules, chooses models, and reports translation results.
aiGenerated: true
---

<!-- Generated from UBIQUITOUS_LANGUAGE.md. Edit that file and run pnpm --filter polystella-docs prebuild. -->

${body}
`,
);
