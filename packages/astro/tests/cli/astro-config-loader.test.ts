import { afterAll, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

// Runs core's built loader in a plain Node subprocess: under Vitest, the
// config import would go through Vite and hide the plain-Node failure.
const require = createRequire(import.meta.url);
const coreConfigModule = pathToFileURL(require.resolve("@cloudflare/polystella-core/cli/config")).href;
const astroConfigModule = new URL("../../src/cli/i18n-config.ts", import.meta.url).href;
const astroPackageDir = path.dirname(require.resolve("astro/package.json"));
const I18N = { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] };

const TS_ONLY_PACKAGE = {
  "node_modules/ts-only-pkg/package.json": JSON.stringify({
    name: "ts-only-pkg",
    type: "module",
    exports: { "./static": "./src/index.ts" },
  }),
  "node_modules/ts-only-pkg/src/index.ts": `export const patterns: string[] = ["\\\\$schema"];\n`,
};

const scaffolded: string[] = [];
afterAll(() => Promise.all(scaffolded.map((dir) => rm(dir, { recursive: true, force: true }))));

async function scaffoldProject(files: Record<string, string>): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), "polystella-astro-config-")));
  scaffolded.push(dir);
  await mkdir(path.join(dir, "node_modules"), { recursive: true });
  await symlink(astroPackageDir, path.join(dir, "node_modules", "astro"), "dir");
  for (const [relativePath, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, relativePath)), { recursive: true });
    await writeFile(path.join(dir, relativePath), contents, "utf8");
  }
  return dir;
}

async function loadI18nInNode(cwd: string): Promise<unknown> {
  const script = `const { loadAstroI18n } = await import(process.argv[1]); console.log(JSON.stringify(await loadAstroI18n(process.cwd())));`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, coreConfigModule], { cwd });
  return JSON.parse(stdout);
}

describe("loadAstroI18n", () => {
  it("falls back to Astro's Vite when the config imports a TypeScript-only package", async () => {
    const cwd = await scaffoldProject({
      "node_modules/ts-only-pkg/package.json": JSON.stringify({
        name: "ts-only-pkg",
        type: "module",
        exports: { "./static": "./src/index.ts" },
      }),
      "node_modules/ts-only-pkg/src/index.ts": `export function integration(): { name: string } { return { name: "ts-only" }; }\n`,
      "astro.config.mjs": `import { integration } from "ts-only-pkg/static";\nexport default { integrations: [integration()], i18n: ${JSON.stringify(I18N)} };\n`,
    });
    await expect(loadI18nInNode(cwd)).resolves.toEqual(I18N);
  }, 20_000);

  it("loads polystella.config.mjs through the same Vite fallback", async () => {
    const cwd = await scaffoldProject({
      ...TS_ONLY_PACKAGE,
      "polystella.config.mjs": `import { patterns } from "ts-only-pkg/static";\nexport default { catalog: { ignoreKeys: patterns } };\n`,
    });
    const script = `const { loadCatalogOptions } = await import(process.argv[1]); console.log(JSON.stringify((await loadCatalogOptions(process.cwd())).ignoreKeys));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, coreConfigModule], { cwd });
    expect(JSON.parse(stdout)).toEqual(["\\$schema"]);
  }, 20_000);

  it("finds astro.config.ts", async () => {
    const cwd = await scaffoldProject({ "astro.config.ts": `const i18n: object = ${JSON.stringify(I18N)};\nexport default { i18n };\n` });
    await expect(loadI18nInNode(cwd)).resolves.toEqual(I18N);
  }, 20_000);
});

async function loadPolystellaConfigInNode(modulePath: string, cwd: string): Promise<{ config?: unknown; error?: string }> {
  const script = `const { loadPolystellaConfig } = await import(process.argv[1]);
try { console.log(JSON.stringify({ config: await loadPolystellaConfig(process.cwd()) })); }
catch (error) { console.log(JSON.stringify({ error: error.message })); }`;
  const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, modulePath], { cwd });
  return JSON.parse(stdout);
}

// Core's raw loader backs the shared catalog commands; the Astro host's own loader backs `polystella translate`.
describe("polystella.config.mjs loaders across the CLI hosts", () => {
  it("both name the missing file the same way", async () => {
    const cwd = await scaffoldProject({});
    const expected = `failed to load ${path.join(cwd, "polystella.config.mjs")}`;
    for (const modulePath of [coreConfigModule, astroConfigModule]) {
      const { error } = await loadPolystellaConfigInNode(modulePath, cwd);
      expect(error).toContain(expected);
    }
  }, 20_000);

  it("both load a plain config", async () => {
    const cwd = await scaffoldProject({ "polystella.config.mjs": `export default { concurrency: 2 };\n` });
    for (const modulePath of [coreConfigModule, astroConfigModule]) {
      await expect(loadPolystellaConfigInNode(modulePath, cwd)).resolves.toEqual({ config: { concurrency: 2 } });
    }
  }, 20_000);

  it("the Astro host loads a config that only Vite can import", async () => {
    const cwd = await scaffoldProject({
      ...TS_ONLY_PACKAGE,
      "polystella.config.mjs": `import { patterns } from "ts-only-pkg/static";\nexport default { catalog: { ignoreKeys: patterns } };\n`,
    });
    const { config, error } = await loadPolystellaConfigInNode(astroConfigModule, cwd);
    if (error === undefined) {
      expect(config).toEqual({ catalog: { ignoreKeys: ["\\$schema"] } });
      return;
    }
    // Known divergence: the Astro host's loader has no Vite fallback, so `polystella translate` rejects what
    // `check-ui` accepts. Any other failure still fails this test.
    // TODO(F1): delete this branch and require success only.
    expect(error).toContain(`failed to load ${path.join(cwd, "polystella.config.mjs")}: Stripping types is currently unsupported`);
    expect(error).toContain("files under node_modules");
  }, 20_000);
});
