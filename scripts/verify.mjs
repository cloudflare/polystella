#!/usr/bin/env node
// `pnpm verify` runs every pre-push check in one checkout, building once and stopping at the first failing step.
// `pnpm verify <package>` runs the focused checks for one package. Each step is a root script CI also runs.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const maxHashedBytes = 4 * 1024 * 1024;

const shared = [
  { label: "Prettier check", command: ["format:check"] },
  { label: "Oxlint", command: ["lint"] },
  { label: "Generated agent context is current", command: ["check:context"] },
];

const packageCheck = (name, prerequisites) => [
  ...shared,
  ...prerequisites,
  { label: `Test ${name}`, command: ["--filter", `@cloudflare/polystella-${name}`, "test"] },
  { label: `Typecheck ${name}`, command: ["--filter", `@cloudflare/polystella-${name}`, "typecheck"] },
];
const buildCore = { label: "Build Core", command: ["build:internal"] };
const buildConstellationLibrary = {
  label: "Build Constellation library",
  command: ["--filter", "@cloudflare/polystella-constellation", "build:lib"],
};

const plans = {
  all: [
    ...shared,
    { label: "Build all public packages", command: ["build"] },
    { label: "Test reusable packages under Node", command: ["test:packages:prebuilt"], standalone: "test:packages" },
    { label: "Test Astro package under Node", command: ["test:node:prebuilt"], standalone: "test:node" },
    { label: "Test reusable packages under workerd", command: ["test:workerd:prebuilt"], standalone: "test:workerd" },
    { label: "Check package boundaries", command: ["test:boundaries:prebuilt"], standalone: "test:boundaries" },
    { label: "Typecheck all public packages", command: ["typecheck:packages"], standalone: "typecheck" },
    { label: "Type-aware Oxlint", command: ["lint:types:prebuilt"], standalone: "lint:types" },
    { label: "Check packed packages in a clean consumer", command: ["check:packages", "--skip-build"], standalone: "check:packages" },
  ],
  core: packageCheck("core", []),
  emdash: packageCheck("emdash", [buildCore]),
  astro: packageCheck("astro", [buildCore]),
  constellation: packageCheck("constellation", [buildCore, buildConstellationLibrary]),
};

const args = process.argv.slice(2);
const target = args[0] ?? "all";
if (args.length > 1 || !Object.hasOwn(plans, target)) {
  console.error(
    `Usage: pnpm verify [${Object.keys(plans)
      .filter((name) => name !== "all")
      .join("|")}]`,
  );
  process.exit(2);
}

const steps = plans[target];
const timings = [];
let before = worktreeState();
if (before === undefined)
  console.warn("Could not read `git status` (not a Git checkout?): skipping the check that steps leave Git-visible files unchanged.");

for (const [index, step] of steps.entries()) {
  const name = `${index + 1}/${steps.length} ${step.label}`;
  const command = `pnpm ${step.command.join(" ")}`;
  console.log(`\n▶ [${name}] ${command}`);
  const started = performance.now();
  // Windows needs a shell to run pnpm.cmd; the arguments are fixed literals, so one command string is safe.
  const options = { cwd: root, stdio: "inherit" };
  const result = process.platform === "win32" ? spawnSync(command, { ...options, shell: true }) : spawnSync("pnpm", step.command, options);
  const seconds = (performance.now() - started) / 1000;
  timings.push([step.label, seconds]);
  if (result.error !== undefined || result.status !== 0) {
    const reason = result.error?.message ?? (result.status === null ? `signal ${result.signal}` : `exit code ${result.status}`);
    fail(`step [${name}] (${command}) failed with ${reason}.`, step);
  }
  const after = worktreeState();
  if (before !== undefined && after === undefined) {
    fail(`could not read \`git status\` after step [${name}] (${command}), so file changes cannot be checked.`, step);
  }
  const changed = changedPaths(before, after);
  if (changed.length > 0) {
    const files = changed.map((file) => `  ${file}`).join("\n");
    fail(`these files in the checkout changed while step [${name}] (${command}) ran:\n${files}`, step);
  }
  before = after;
  console.log(`✔ [${name}] ${seconds.toFixed(1)}s`);
}

printTimings();
console.log(`\n✔ pnpm verify${target === "all" ? "" : ` ${target}`} passed.`);

function fail(message, step) {
  printTimings();
  const hint = step.standalone === undefined ? `pnpm ${step.command.join(" ")}` : `pnpm ${step.standalone}`;
  console.error(`\n✖ pnpm verify failed: ${message}\n  Rerun it alone with: ${hint}`);
  process.exit(1);
}

function printTimings() {
  const total = timings.reduce((sum, [, seconds]) => sum + seconds, 0);
  console.log("\nStep timings:");
  for (const [label, seconds] of timings) console.log(`  ${seconds.toFixed(1).padStart(6)}s  ${label}`);
  console.log(`  ${total.toFixed(1).padStart(6)}s  total`);
}

// Status plus a fingerprint of every Git-visible changed or untracked file, so edits to already-dirty files are caught too.
function worktreeState() {
  const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "--untracked-files=all"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error !== undefined || result.status !== 0) return undefined;
  const state = new Map();
  const entries = result.stdout.split("\0");
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (entry === undefined || entry.length < 4) continue;
    const file = entry.slice(3);
    state.set(file, `${entry.slice(0, 2)} ${fingerprint(file)}`);
    if (/[RC]/.test(entry.slice(0, 2))) index++;
  }
  return state;
}

// Symlinks are compared by target, never followed; files above the limit by size and mtime, so memory stays bounded.
function fingerprint(file) {
  const absolute = path.join(root, file);
  try {
    const stats = lstatSync(absolute);
    if (stats.isSymbolicLink()) return `link ${readlinkSync(absolute)}`;
    if (!stats.isFile()) return "not-a-file";
    if (stats.size > maxHashedBytes) return `size ${stats.size} mtime ${stats.mtimeMs}`;
    return createHash("sha256").update(readFileSync(absolute)).digest("hex");
  } catch {
    return "missing";
  }
}

function changedPaths(previous, next) {
  if (previous === undefined || next === undefined) return [];
  const files = new Set([...previous.keys(), ...next.keys()]);
  return [...files].filter((file) => previous.get(file) !== next.get(file)).sort();
}
