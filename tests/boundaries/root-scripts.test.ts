import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SCRIPTS = join(ROOT, "scripts");
const DOCS = [
  "AGENTS.md",
  "PACKAGE_ARCHITECTURE.md",
  "ARCHITECTURE.md",
  "skills/polystella-consumer/SKILL.md",
  "skills/polystella-contributor/SKILL.md",
  "skills/polystella-emdash-agent/SKILL.md",
];

function run(script: string, args: string[], cwd: string) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd, encoding: "utf8" });
  return { status: result.status, output: result.stdout + result.stderr };
}

describe("build-llms-full.mjs --check", () => {
  let sandbox: string;
  let script: string;
  let target: string;

  // The script resolves its package root from its own location, so each test copies it next to fresh copies of the docs.
  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "polystella-llms-"));
    script = join(sandbox, "scripts", "build-llms-full.mjs");
    target = join(sandbox, "llms-full.txt");
    mkdirSync(dirname(script), { recursive: true });
    cpSync(join(SCRIPTS, "build-llms-full.mjs"), script);
    for (const doc of DOCS) {
      mkdirSync(dirname(join(sandbox, doc)), { recursive: true });
      cpSync(join(ROOT, doc), join(sandbox, doc));
    }
  });
  afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

  it("fails without creating the file when it is missing", () => {
    const result = run(script, ["--check"], sandbox);
    expect(result.status).toBe(1);
    expect(result.output).toContain("pnpm build:llms");
    expect(existsSync(target)).toBe(false);
  });

  it("passes on freshly generated output", () => {
    expect(run(script, [], sandbox).status).toBe(0);
    const result = run(script, ["--check"], sandbox);
    expect(result.status).toBe(0);
    expect(result.output).toContain("llms-full.txt is current");
  });

  it("fails on stale output and leaves the file untouched", () => {
    const stale = "stale\n";
    writeFileSync(target, stale);
    const result = run(script, ["--check"], sandbox);
    expect(result.status).toBe(1);
    expect(result.output).toContain("pnpm build:llms");
    expect(readFileSync(target, "utf8")).toBe(stale);
  });

  it("fails when a source doc changes after generation", () => {
    expect(run(script, [], sandbox).status).toBe(0);
    writeFileSync(join(sandbox, "AGENTS.md"), `${readFileSync(join(sandbox, "AGENTS.md"), "utf8")}\nnew line\n`);
    expect(run(script, ["--check"], sandbox).status).toBe(1);
  });
});

describe("verify.mjs", () => {
  // Exercising the step loop and mutation guard needs a full build, so only argument validation is covered.
  it.each([["bogus"], ["core", "extra"]])("rejects arguments %j with exit 2 and a usage line", (...args) => {
    const result = run(join(SCRIPTS, "verify.mjs"), args, ROOT);
    expect(result.status).toBe(2);
    expect(result.output).toContain("Usage: pnpm verify [core|emdash|astro|constellation]");
  });
});
