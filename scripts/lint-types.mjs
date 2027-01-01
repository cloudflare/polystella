// Type-aware Oxlint over the projects `pnpm typecheck:packages` checks. Only files those tsconfigs include are passed,
// so no file is linted without types; `--type-check` fails on unresolved imports, such as a missing package build.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const projects = [
  "packages/core/tsconfig.json",
  "packages/emdash/tsconfig.json",
  "packages/astro/tsconfig.json",
  "packages/constellation/tsconfig.json",
  "packages/constellation/ui/tsconfig.json",
  "packages/constellation/workspace/tsconfig.json",
];

const files = new Set();
for (const project of projects) {
  const host = {
    ...ts.sys,
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
      throw new Error(`${project}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`);
    },
  };
  const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, project), undefined, host);
  const errors = parsed?.errors.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")) ?? ["unreadable"];
  if (parsed === undefined || errors.length > 0) throw new Error(`${project}: ${errors.join("; ")}`);
  for (const file of parsed.fileNames) files.add(path.relative(root, file));
}

console.log(`Type-aware lint: ${files.size} files from ${projects.length} TypeScript projects.`);
const oxlintManifest = createRequire(import.meta.url).resolve("oxlint/package.json");
const oxlint = path.join(path.dirname(oxlintManifest), JSON.parse(readFileSync(oxlintManifest, "utf8")).bin.oxlint);
// shortcut: one command line holds every path (about 16k characters now); split into chunks if it nears Windows' 32k limit.
const result = spawnSync(process.execPath, [oxlint, "--type-aware", "--type-check", ...process.argv.slice(2), ...files], {
  cwd: root,
  stdio: "inherit",
});
if (result.error !== undefined) throw result.error;
process.exitCode = result.status ?? 1;
