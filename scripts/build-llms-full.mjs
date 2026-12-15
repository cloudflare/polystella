#!/usr/bin/env node
/**
 * Regenerate `llms-full.txt` from the canonical agent docs.
 *
 * `llms-full.txt` is a single-file concatenation of AGENTS.md,
 * PACKAGE_ARCHITECTURE.md, ARCHITECTURE.md, and the SKILL.md files. External retrieval-
 * based agents (per https://llmstxt.org/) can fetch this one file
 * to load the full agent context without crawling the repo.
 *
 * Run from the package root:
 *   pnpm build:llms
 *   pnpm check:context   # --check: fail without writing when the file is stale
 *
 * The test in `packages/astro/tests/docs.test.ts` checks that the file's section
 * ordering matches expectations. It does NOT enforce byte-for-byte
 * equality with the regenerated content — re-run this script after
 * meaningful edits to the source docs.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");

const SOURCES = [
  "AGENTS.md",
  "PACKAGE_ARCHITECTURE.md",
  "ARCHITECTURE.md",
  "skills/polystella-consumer/SKILL.md",
  "skills/polystella-contributor/SKILL.md",
  "skills/polystella-emdash-agent/SKILL.md",
];

const HEADER = `# PolyStella — full agent context

This file is the auto-generated concatenation of all agent-facing
docs for the PolyStella package. Regenerate with \`pnpm build:llms\`.

Constituent files (in order):
${SOURCES.map((s) => `  - ${s}`).join("\n")}

---

`;

const parts = SOURCES.map((relPath) => {
  const abs = path.join(PACKAGE_ROOT, relPath);
  const body = readFileSync(abs, "utf8");
  return `<!-- BEGIN ${relPath} -->\n\n${body.trimEnd()}\n\n<!-- END ${relPath} -->\n`;
});

const output = HEADER + parts.join("\n---\n\n");
const target = path.join(PACKAGE_ROOT, "llms-full.txt");

if (process.argv.includes("--check")) {
  const current = existsSync(target) ? readFileSync(target, "utf8") : undefined;
  if (current !== output) {
    console.error("llms-full.txt is out of date with its source docs. Run `pnpm build:llms` and commit the result.");
    process.exit(1);
  }
  console.log(`llms-full.txt is current (${SOURCES.length} sources, ${Buffer.byteLength(output)} bytes)`);
} else {
  writeFileSync(target, output);
  console.log(`Wrote llms-full.txt (${SOURCES.length} sources, ${Buffer.byteLength(output)} bytes)`);
}
