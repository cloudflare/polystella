#!/usr/bin/env node
/**
 * Regenerate `llms-full.txt` from the canonical agent docs.
 *
 * `llms-full.txt` is a single-file concatenation of AGENTS.md,
 * PACKAGE_ARCHITECTURE.md, the package contributor guides,
 * UBIQUITOUS_LANGUAGE.md, ARCHITECTURE.md, and the SKILL.md files.
 * External retrieval-based agents (per https://llmstxt.org/) can fetch
 * this one file to load the full agent context without crawling the repo.
 *
 * Run from the package root:
 *   pnpm build:llms
 *   pnpm check:context   # --check: fail without writing when the file is stale
 *
 * `pnpm check:context` (and CI) enforces byte-for-byte parity with the
 * source docs; `packages/astro/tests/docs.test.ts` checks section ordering
 * and links, and `tests/boundaries/root-scripts.test.ts` checks workflow
 * trigger parity and regeneration determinism.
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(__dirname, "..");

export const PACKAGE_GUIDES = [
  "packages/core/AGENTS.md",
  "packages/astro/AGENTS.md",
  "packages/emdash/AGENTS.md",
  "packages/constellation/AGENTS.md",
];

export const SOURCES = [
  "AGENTS.md",
  "PACKAGE_ARCHITECTURE.md",
  ...PACKAGE_GUIDES,
  "UBIQUITOUS_LANGUAGE.md",
  "ARCHITECTURE.md",
  "skills/polystella-consumer/SKILL.md",
  "skills/polystella-contributor/SKILL.md",
  "skills/polystella-emdash-agent/SKILL.md",
];

const HEADER = `# PolyStella — full agent context

This file concatenates the canonical agent docs. Regenerate with \`pnpm build:llms\`.
Links are relative to the source path shown at the start of each section.

Constituent files (in order):
${SOURCES.map((s) => `  - ${s}`).join("\n")}

---

`;

function main() {
  const missing = SOURCES.filter((relPath) => !existsSync(path.join(PACKAGE_ROOT, relPath)));
  if (missing.length > 0) {
    console.error(`Missing llms-full.txt source doc(s): ${missing.join(", ")}`);
    process.exit(1);
  }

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
}

const entry = process.argv[1];
if (entry && existsSync(entry) && realpathSync(entry) === fileURLToPath(import.meta.url)) main();
