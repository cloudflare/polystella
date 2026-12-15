import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PACKAGE_GUIDES, SOURCES } from "../../scripts/build-llms-full.mjs";

const ROOT = process.cwd();
const SCRIPTS = join(ROOT, "scripts");

function workspacePackageGuides(root: string): string[] {
  return readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, "packages", entry.name, "package.json")))
    .map((entry) => `packages/${entry.name}/AGENTS.md`)
    .sort();
}

function omittedPackageGuides(root: string, configuredSources: readonly string[]): string[] {
  const configured = new Set(configuredSources);
  return workspacePackageGuides(root).filter((guide) => !configured.has(guide));
}

it("includes every workspace package guide in PACKAGE_GUIDES and SOURCES and catches omissions", () => {
  const expected = workspacePackageGuides(ROOT);
  expect(expected).toEqual([
    "packages/astro/AGENTS.md",
    "packages/constellation/AGENTS.md",
    "packages/core/AGENTS.md",
    "packages/emdash/AGENTS.md",
  ]);
  for (const guide of expected) expect(existsSync(join(ROOT, guide)), guide).toBe(true);
  expect([...PACKAGE_GUIDES].sort()).toEqual(expected);
  expect(SOURCES.filter((doc) => doc.startsWith("packages/") && doc.endsWith("/AGENTS.md")).sort()).toEqual(expected);
  expect(omittedPackageGuides(ROOT, SOURCES)).toEqual([]);
  // Prove removing a guide from the configured source list fails completeness detection.
  const withoutFirst = SOURCES.filter((doc) => doc !== expected[0]);
  expect(omittedPackageGuides(ROOT, withoutFirst)).toEqual([expected[0]]);
});

function docsWorkflowPaths(event: "push" | "pull_request"): string[] {
  const workflow = readFileSync(join(ROOT, ".github/workflows/docs.yml"), "utf8");
  // shortcut: reads the workflow's simple block lists; use a YAML parser if their format changes.
  const trigger = workflow.match(new RegExp(`^  ${event}:\\r?\\n((?:^ {4,}[^\\n]*\\n)+)`, "m"))?.[1] ?? "";
  return [...trigger.matchAll(/^ {6}- "([^"]+)"\s*$/gm)].map((match) => match[1]).filter((value): value is string => value !== undefined);
}

it("the Docs workflow uses matching push and pull_request path triggers covering every context input", () => {
  const pushPaths = docsWorkflowPaths("push");
  const prPaths = docsWorkflowPaths("pull_request");
  expect(pushPaths).toEqual(prPaths);
  for (const input of [...SOURCES, "scripts/build-llms-full.mjs", "llms-full.txt", ".github/workflows/docs.yml"]) {
    expect(
      pushPaths.some((pattern) => posix.matchesGlob(input, pattern)),
      input,
    ).toBe(true);
  }
});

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
    for (const doc of SOURCES) {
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

  it("checks context even when invoked through a symlinked path", () => {
    const link = join(sandbox, "workspace-link");
    symlinkSync(sandbox, link, "junction");
    const result = run(join(link, "scripts", "build-llms-full.mjs"), ["--check"], sandbox);
    expect(result).toMatchObject({ status: 1, output: expect.stringContaining("pnpm build:llms") });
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

  it("regenerates byte-for-byte deterministically", () => {
    expect(run(script, [], sandbox).status).toBe(0);
    const first = readFileSync(target);
    expect(run(script, [], sandbox).status).toBe(0);
    expect(readFileSync(target).equals(first)).toBe(true);
  });

  it.each(PACKAGE_GUIDES)("fails without writing when %s changes or goes missing", (guide) => {
    expect(run(script, [], sandbox).status).toBe(0);
    const generated = readFileSync(target);
    const source = join(sandbox, guide);
    writeFileSync(source, `${readFileSync(source, "utf8")}\nnew line\n`);
    expect(run(script, ["--check"], sandbox)).toMatchObject({ status: 1, output: expect.stringContaining("pnpm build:llms") });
    expect(readFileSync(target).equals(generated)).toBe(true);

    rmSync(source);
    expect(run(script, ["--check"], sandbox)).toMatchObject({
      status: 1,
      output: expect.stringContaining(`Missing llms-full.txt source doc(s): ${guide}`),
    });
    expect(readFileSync(target).equals(generated)).toBe(true);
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
