// @ts-check

import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const CATALOG_COMMANDS = ["check-ui", "sync-ui", "translate-ui"];
const I18N = `{ defaultLocale: "en-US", locales: ["en-US", "pt-BR"] }`;
const hosts = [
  { name: "Astro", cli: path.join("node_modules", "@cloudflare", "polystella-astro", "dist", "cli.js") },
  { name: "EmDash", cli: path.join("node_modules", "@cloudflare", "polystella-emdash", "dist", "cli.js") },
];

/**
 * Drives both packed CLI hosts from an installed consumer and asserts what they share: the Core catalog commands,
 * help, errors, exit codes, and how `polystella.config.mjs` is found. Astro-only verbs (`translate`, `audit-mdx`)
 * and verbs one host lacks (`help` is EmDash-only, `--version` Astro-only) are deliberately not part of the shared contract.
 */
export async function checkCliHosts(consumerDirectory) {
  const fixtures = path.join(consumerDirectory, "cli-fixtures");
  const clean = await writeFixture(fixtures, "clean", { pt: { greeting: "Ola" } });
  const drifted = await writeFixture(fixtures, "drifted", { pt: {} });
  const noI18n = await writeFixture(fixtures, "no-i18n", { astroConfig: "export default {};\n" });
  const missingAstroConfig = await writeFixture(fixtures, "missing-astro-config", { astroConfig: null });
  const emptyPlaceholder = await writeFixture(fixtures, "empty-placeholder", { pt: { greeting: "" } });
  // Node can't import a TypeScript-only package from node_modules, so this config loads only through Astro's Vite.
  const viteOnlyConfig = await writeFixture(fixtures, "vite-only-config", {
    pt: { greeting: "Ola", ignored: "x" },
    polystellaConfig: `import { patterns } from "ts-only-pkg/static";\nexport default { catalog: { ignoreKeys: patterns } };\n`,
    files: {
      "node_modules/ts-only-pkg/package.json": JSON.stringify({
        name: "ts-only-pkg",
        type: "module",
        exports: { "./static": "./src/index.ts" },
      }),
      "node_modules/ts-only-pkg/src/index.ts": `export const patterns: string[] = ["^ignored$"];\n`,
    },
  });
  const contextFile = await writeFixture(fixtures, "context-file", {
    pt: { greeting: "Ola" },
    files: { "src/content/i18n/en-US.context.json": `${JSON.stringify({ greeting: "A hint", stale: "A hint" })}\n` },
  });
  const missingContextFile = await writeFixture(fixtures, "missing-context-file", {
    pt: { greeting: "Ola" },
    polystellaConfig: `export default { catalog: { contextFile: "missing.context.json" } };\n`,
  });
  const invalidConfig = await writeFixture(fixtures, "invalid-config", {
    pt: { greeting: "Ola" },
    polystellaConfig: `export default { catalog: { ignoreKeys: "not-an-array" } };\n`,
  });

  for (const host of hosts) {
    const run = (cwd, ...args) => runHost(consumerDirectory, host, cwd, args);

    for (const args of [[], ["--help"], ["-h"]]) {
      expectExit(host, args, run(consumerDirectory, ...args), 0, { stdout: [...CATALOG_COMMANDS.map((name) => `${name} `)] });
    }
    for (const command of CATALOG_COMMANDS) {
      expectExit(host, [command, "--help"], run(consumerDirectory, command, "--help"), 0, { stdout: [`polystella ${command}`] });
    }

    expectExit(host, ["bogus"], run(consumerDirectory, "bogus"), 1, { stderr: ["unknown", "bogus", "check-ui"] });
    expectExit(host, ["check-ui", "--bogus"], run(consumerDirectory, "check-ui", "--bogus"), 1, {
      stderr: ["Unknown flag: --bogus", "polystella check-ui"],
    });
    expectExit(host, ["sync-ui", "--base"], run(consumerDirectory, "sync-ui", "--base"), 1, { stderr: ["--base requires a value"] });

    expectExit(host, ["check-ui", "(in sync, no polystella.config.mjs)"], run(clean, "check-ui"), 0, { stdout: ["drift check passed"] });
    expectExit(host, ["check-ui", "(drifted)"], run(drifted, "check-ui"), 1, { stderr: ["greeting"] });
    expectExit(host, ["sync-ui", "--check", "(in sync)"], run(clean, "sync-ui", "--check"), 0);
    expectExit(host, ["sync-ui", "--check", "(drifted)"], run(drifted, "sync-ui", "--check"), 2);
    expectExit(host, ["translate-ui", "(nothing to fill)"], run(clean, "translate-ui"), 0, { stdout: ["no empty placeholders"] });
    expectExit(host, ["check-ui", "(context file)"], run(contextFile, "check-ui"), 0, { stdout: ["drift check passed"] });
    expectExit(host, ["sync-ui", "--check", "(context file)"], run(contextFile, "sync-ui", "--check"), 0);
    expectExit(host, ["translate-ui", "(context file)"], run(contextFile, "translate-ui"), 0, {
      stdout: ["2 hint(s) from src/content/i18n/en-US.context.json"],
      stderr: ["not in en-US.json: stale"],
    });
    expectExit(host, ["translate-ui", "(missing catalog.contextFile)"], run(missingContextFile, "translate-ui"), 1, {
      stderr: ["catalog.contextFile missing.context.json does not exist"],
    });

    expectExit(host, ["check-ui", "(Vite-only polystella.config.mjs)"], run(viteOnlyConfig, "check-ui"), 0, {
      stdout: ["drift check passed"],
    });
    expectExit(host, ["check-ui", "(invalid polystella.config.mjs)"], run(invalidConfig, "check-ui"), 1, {
      stderr: ["catalog.ignoreKeys"],
    });
    expectExit(host, ["translate-ui", "(placeholder, no polystella.config.mjs)"], run(emptyPlaceholder, "translate-ui"), 1, {
      stderr: ["failed to load", "polystella.config.mjs"],
    });
    expectExit(host, ["check-ui", "(no i18n block)"], run(noI18n, "check-ui"), 1, { stderr: ["missing an `i18n` block"] });
    expectExit(host, ["check-ui", "(no astro.config)"], run(missingAstroConfig, "check-ui"), 1, { stderr: ["no Astro config found"] });
  }

  const [astro, emdash] = hosts;
  if (astro === undefined || emdash === undefined) throw new Error("CLI host list is incomplete");
  expectExit(astro, ["translate", "--help"], runHost(consumerDirectory, astro, consumerDirectory, ["translate", "--help"]), 0, {
    stdout: ["polystella translate"],
  });
  expectExit(astro, ["translate", "--bogus"], runHost(consumerDirectory, astro, consumerDirectory, ["translate", "--bogus"]), 1, {
    stderr: ["Unknown flag: --bogus"],
  });
  expectExit(emdash, ["translate"], runHost(consumerDirectory, emdash, consumerDirectory, ["translate"]), 1, {
    stderr: ["unknown catalog command: translate"],
  });
}

async function writeFixture(fixtures, name, { pt, astroConfig, polystellaConfig, files = {} }) {
  const directory = path.join(fixtures, name);
  const catalogs = path.join(directory, "src", "content", "i18n");
  await mkdir(catalogs, { recursive: true });
  if (astroConfig !== null) await writeFile(path.join(directory, "astro.config.mjs"), astroConfig ?? `export default { i18n: ${I18N} };\n`);
  if (pt !== undefined) {
    await writeFile(path.join(catalogs, "en-US.json"), `${JSON.stringify({ greeting: "Hello" }, null, 2)}\n`);
    await writeFile(path.join(catalogs, "pt-BR.json"), `${JSON.stringify(pt, null, 2)}\n`);
  }
  if (polystellaConfig !== undefined) await writeFile(path.join(directory, "polystella.config.mjs"), polystellaConfig);
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(directory, file)), { recursive: true });
    await writeFile(path.join(directory, file), contents);
  }
  return directory;
}

function runHost(consumerDirectory, host, cwd, args) {
  const result = spawnSync(process.execPath, [path.join(consumerDirectory, host.cli), ...args], {
    cwd,
    encoding: "utf8",
    timeout: 120_000,
  });
  if (result.error !== undefined) throw result.error;
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

function expectExit(host, args, result, code, { stdout = [], stderr = [] } = {}) {
  const label = `${host.name} CLI \`${args.join(" ")}\``;
  const problems = [
    ...(result.code === code ? [] : [`exit ${result.code}, expected ${code}`]),
    ...stdout.filter((text) => !result.stdout.includes(text)).map((text) => `stdout lacks ${JSON.stringify(text)}`),
    ...stderr.filter((text) => !result.stderr.includes(text)).map((text) => `stderr lacks ${JSON.stringify(text)}`),
  ];
  if (problems.length > 0) throw new Error(`${label}: ${problems.join("; ")}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
}
