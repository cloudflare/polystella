#!/usr/bin/env node
// @ts-check

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { checkCliHosts } from "./check-cli-hosts.mjs";
import { cleanupCommands, runCommand } from "./run-command.mjs";

const repositoryRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const pnpm = process.platform === "win32" ? "pnpm.cmd" : "pnpm";
const CONTEXT_SENTINEL = "CONTEXT_HINT_SENTINEL_5b1e";
const packages = [
  {
    directory: path.join(repositoryRoot, "packages", "astro"),
    name: "@cloudflare/polystella-astro",
    exports: [
      ".",
      "./runtime",
      "./runtime/middleware",
      "./content",
      "./i18n",
      "./catalog",
      "./catalog/middleware",
      "./catalog/astro",
      "./react",
      "./recipes",
      "./recipes/starlight",
      "./client",
    ],
    internalDependencies: ["@cloudflare/polystella-core"],
    allowedTopLevel: [
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "client.d.ts",
      "dist",
      "package.json",
      "src",
      "tsconfig.build.json",
      "tsconfig.json",
      "types-internal",
    ],
    requiredFiles: [
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "client.d.ts",
      "dist/cli.js",
      "dist/index.d.ts",
      "dist/index.js",
      "src/index.ts",
    ],
    executable: "dist/cli.js",
  },
  {
    directory: path.join(repositoryRoot, "packages", "core"),
    name: "@cloudflare/polystella-core",
    exports: [
      ".",
      "./catalog",
      "./catalog/translate",
      "./adapters",
      "./providers",
      "./providers/workers-ai",
      "./providers/anthropic",
      "./cli",
      "./cli/check-ui",
      "./cli/config",
      "./cli/drift",
      "./cli/glossary",
      "./cli/run-command",
      "./cli/sync",
      "./cli/sync-ui",
      "./cli/translate-ui",
    ],
    internalDependencies: [],
    allowedTopLevel: ["CHANGELOG.md", "LICENSE", "README.md", "dist", "package.json", "src"],
    requiredFiles: [
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "dist/index.d.ts",
      "dist/index.js",
      "dist/adapters/index.d.ts",
      "dist/adapters/index.js",
      "dist/providers/index.d.ts",
      "dist/providers/index.js",
      "dist/cli/index.d.ts",
      "dist/cli/index.js",
      "src/index.ts",
      "src/adapters/index.ts",
      "src/providers/index.ts",
      "src/cli/index.ts",
    ],
  },
  {
    directory: path.join(repositoryRoot, "packages", "emdash"),
    name: "@cloudflare/polystella-emdash",
    exports: [".", "./admin", "./api", "./astro", "./client", "./config", "./content", "./openapi", "./openapi.json", "./queue"],
    internalDependencies: ["@cloudflare/polystella-core"],
    allowedTopLevel: ["CHANGELOG.md", "LICENSE", "README.md", "client.d.ts", "dist", "package.json", "src"],
    requiredFiles: [
      "CHANGELOG.md",
      "LICENSE",
      "README.md",
      "dist/admin.d.ts",
      "dist/admin.js",
      "dist/astro.d.ts",
      "dist/astro.js",
      "dist/cli.js",
      "dist/config.d.ts",
      "dist/config.js",
      "dist/index.d.ts",
      "dist/index.js",
      "dist/openapi.json",
      "dist/skills/polystella-emdash-agent/SKILL.md",
      "src/admin.tsx",
      "src/astro.ts",
      "src/index.ts",
      "client.d.ts",
    ],
    executable: "dist/cli.js",
  },
  {
    directory: path.join(repositoryRoot, "packages", "constellation"),
    name: "@cloudflare/polystella-constellation",
    exports: [".", "./server", "./cloudflare", "./cloudflare/jobs", "./node"],
    internalDependencies: ["@cloudflare/polystella-core"],
    allowedTopLevel: ["CHANGELOG.md", "LICENSE", "README.md", "dist", "package.json", "src", "template"],
    requiredFiles: [
      "LICENSE",
      "dist/node/cli.js",
      "template/common/src/example-format.ts",
      "template/workers/package.json",
      "template/workers/gitignore",
      "template/node/package.json",
      "template/node/gitignore",
      "template/node/src/server.ts",
      "README.md",
      "dist/index.d.ts",
      "dist/index.js",
      "dist/server/index.js",
      "dist/cloudflare.js",
      "dist/node/index.js",
      "dist/ui/index.html",
      "dist/ui/_headers",
      "dist/ui/reference/index.html",
      "src/index.ts",
    ],
    // The UI is a Vite bundle of third-party code; its maps would point outside the package.
    prebuiltDirectory: "dist/ui/",
    openapi: "openapi.json",
    executable: "dist/node/cli.js",
  },
];
// Without `@cloudflare/polystella-constellation/cloudflare/jobs`, which loads only on Workers: tests/workerd covers it.
const lowerPackageEntries = [
  "@cloudflare/polystella-core",
  "@cloudflare/polystella-core/catalog",
  "@cloudflare/polystella-core/catalog/translate",
  "@cloudflare/polystella-core/adapters",
  "@cloudflare/polystella-core/providers",
  "@cloudflare/polystella-core/providers/workers-ai",
  "@cloudflare/polystella-core/providers/anthropic",
  "@cloudflare/polystella-core/cli",
  "@cloudflare/polystella-core/cli/check-ui",
  "@cloudflare/polystella-core/cli/config",
  "@cloudflare/polystella-core/cli/drift",
  "@cloudflare/polystella-core/cli/glossary",
  "@cloudflare/polystella-core/cli/run-command",
  "@cloudflare/polystella-core/cli/sync",
  "@cloudflare/polystella-core/cli/sync-ui",
  "@cloudflare/polystella-core/cli/translate-ui",
  "@cloudflare/polystella-emdash",
  "@cloudflare/polystella-emdash/admin",
  "@cloudflare/polystella-emdash/api",
  "@cloudflare/polystella-emdash/astro",
  "@cloudflare/polystella-emdash/config",
  "@cloudflare/polystella-emdash/content",
  "@cloudflare/polystella-emdash/openapi",
  "@cloudflare/polystella-emdash/queue",
  "@cloudflare/polystella-constellation",
  "@cloudflare/polystella-constellation/server",
  "@cloudflare/polystella-constellation/cloudflare",
  "@cloudflare/polystella-constellation/node",
];
const nodeSafeAstroEntries = [
  "@cloudflare/polystella-astro",
  "@cloudflare/polystella-astro/catalog",
  "@cloudflare/polystella-astro/catalog/middleware",
  "@cloudflare/polystella-astro/catalog/astro",
  "@cloudflare/polystella-astro/recipes",
  "@cloudflare/polystella-astro/recipes/starlight",
];

let temporaryRoot;
let cleanupPromise;
let handlingFailure = false;

process.once("SIGINT", () => void fail(undefined, 130));
process.once("SIGTERM", () => void fail(undefined, 143));
process.once("uncaughtException", (error) => void fail(error, 1));
process.once("unhandledRejection", (error) => void fail(error, 1));

await main().catch((error) => fail(error, 1));

async function main() {
  temporaryRoot = await mkdtemp(path.join(tmpdir(), "polystella-packages-"));
  const packDirectory = path.join(temporaryRoot, "tarballs");
  const consumerDirectory = path.join(temporaryRoot, "consumer");
  try {
    const rootManifest = JSON.parse(await readFile(path.join(repositoryRoot, "package.json"), "utf8"));
    assertEqual("workspace root private", rootManifest.private, true);
    for (const { name } of packages) {
      assertEqual(`workspace root dependency ${name}`, rootManifest.devDependencies?.[name], "workspace:*");
    }
    // --skip-build reuses a `pnpm build` that already ran earlier in the same CI job.
    if (!process.argv.includes("--skip-build")) await runCommand(pnpm, ["build"], { cwd: repositoryRoot, timeoutMs: 300_000 });
    await mkdir(packDirectory, { recursive: true });
    await mkdir(consumerDirectory, { recursive: true });

    const packedPackages = new Map();
    for (const packageInfo of packages) {
      const sourceManifest = JSON.parse(await readFile(path.join(packageInfo.directory, "package.json"), "utf8"));
      if (typeof sourceManifest.version !== "string") throw new Error(`${packageInfo.name}: source version is missing`);
      assertSourceManifest(packageInfo, sourceManifest);
      await runCommand(pnpm, ["pack", "--pack-destination", packDirectory], { cwd: packageInfo.directory });
      const tarballPath = path.join(packDirectory, `${packageInfo.name.slice(1).replace("/", "-")}-${sourceManifest.version}.tgz`);
      if (!existsSync(tarballPath)) throw new Error(`pnpm did not create ${tarballPath}`);

      const files = readTarball(await readFile(tarballPath));
      const packedManifestFile = files.get("package/package.json");
      if (packedManifestFile === undefined) throw new Error(`${packageInfo.name}: package.json is missing from tarball`);
      const packedManifest = JSON.parse(packedManifestFile.contents.toString("utf8"));
      assertManifest(packageInfo, packedManifest, files);
      assertTarball(packageInfo, files);
      if (packageInfo.openapi !== undefined) await assertReferencePages(packageInfo, files);
      packedPackages.set(packageInfo.name, { manifest: packedManifest, tarballPath });
    }

    const astroPackage = packedPackages.get("@cloudflare/polystella-astro");
    if (astroPackage === undefined) throw new Error("missing Astro package");
    const astroVersion = astroPackage.manifest.version;
    for (const packageInfo of packages) {
      const packed = packedPackages.get(packageInfo.name);
      if (packed === undefined) throw new Error(`missing packed package ${packageInfo.name}`);
      const actualInternalDependencies = Object.keys(packed.manifest.dependencies ?? {}).filter((name) =>
        name.startsWith("@cloudflare/polystella"),
      );
      assertEqual(
        `${packageInfo.name} internal dependencies`,
        actualInternalDependencies.sort(),
        [...packageInfo.internalDependencies].sort(),
      );
      for (const dependency of packageInfo.internalDependencies) {
        const dependencyPackage = packedPackages.get(dependency);
        if (dependencyPackage === undefined) throw new Error(`missing packed dependency ${dependency}`);
        assertEqual(
          `${packageInfo.name} dependency ${dependency}`,
          packed.manifest.dependencies?.[dependency],
          `^${dependencyPackage.manifest.version}`,
        );
      }
    }

    await writeConsumer(consumerDirectory, packedPackages);
    await runCommand(pnpm, ["install", "--ignore-scripts"], { cwd: consumerDirectory, timeoutMs: 300_000 });
    await assertTarballInstall(consumerDirectory, packedPackages);

    await runCommand(process.execPath, ["check-imports.mjs"], { cwd: consumerDirectory });
    const cli = await runCommand(
      process.execPath,
      [path.join("node_modules", "@cloudflare", "polystella-astro", "dist", "cli.js"), "--version"],
      { cwd: consumerDirectory },
    );
    assertEqual("canonical CLI version", cli.stdout.trim(), astroVersion);
    await checkCliHosts(consumerDirectory);
    await runCommand(
      process.execPath,
      [path.join("node_modules", "@cloudflare", "polystella-constellation", "dist", "node", "cli.js"), "init", "constellation-app"],
      { cwd: consumerDirectory },
    );
    for (const file of [".gitignore", "package.json", "wrangler.jsonc", "src/worker.ts"]) {
      if (!existsSync(path.join(consumerDirectory, "constellation-app", file))) throw new Error(`Constellation init didn't write ${file}`);
    }
    await runCommand(
      process.execPath,
      [
        path.join("node_modules", "@cloudflare", "polystella-constellation", "dist", "node", "cli.js"),
        "init",
        "--target",
        "node",
        "constellation-node-app",
      ],
      { cwd: consumerDirectory },
    );
    for (const file of [".gitignore", "env.example", "package.json", "src/server.ts", "src/example-format.ts"]) {
      if (!existsSync(path.join(consumerDirectory, "constellation-node-app", file))) {
        throw new Error(`Constellation init --target node didn't write ${file}`);
      }
    }
    await checkConstellationNodeApp(path.join(consumerDirectory, "constellation-node-app"));
    await checkConstellationRecover(consumerDirectory);
    await runCommand(pnpm, ["exec", "astro", "build"], {
      cwd: consumerDirectory,
      env: { ...process.env, CI: "true" },
      timeoutMs: 180_000,
    });
    await runCommand(pnpm, ["exec", "tsc", "--noEmit"], { cwd: consumerDirectory, timeoutMs: 180_000 });
    await runCommand(pnpm, ["exec", "astro", "build", "--config", "astro.emdash.config.mjs"], {
      cwd: consumerDirectory,
      timeoutMs: 180_000,
    });
    await runCommand(pnpm, ["exec", "tsc", "--noEmit", "-p", "tsconfig.emdash.json"], {
      cwd: consumerDirectory,
      timeoutMs: 180_000,
    });

    console.log(
      `check:packages passed: ${packages.length} tarballs, Astro ${astroVersion}, ${lowerPackageEntries.length + nodeSafeAstroEntries.length} runtime imports, full/EmDash Astro checks, and all CLIs`,
    );
  } finally {
    await cleanup();
  }
}

// runCommand's output is piped, so recover must refuse to make a link and only answer --help.
async function checkConstellationRecover(consumerDirectory) {
  const cli = path.join(consumerDirectory, "node_modules", "@cloudflare", "polystella-constellation", "dist", "node", "cli.js");
  const cwd = path.join(consumerDirectory, "constellation-node-app");
  const help = await runCommand(process.execPath, [cli, "recover", "--help"], { cwd });
  if (!help.stdout.startsWith("Usage: polystella-constellation recover")) throw new Error("Constellation recover --help printed no usage");
  const refusal = await runCommand(process.execPath, [cli, "recover", "a@example.com"], { cwd }).then(
    () => "",
    (error) => String(error),
  );
  if (!refusal.includes("interactive terminal")) throw new Error(`Constellation recover ran without a terminal\n${refusal}`);
}

// The generated app resolves the packed package from the consumer's node_modules one level up.
async function checkConstellationNodeApp(directory) {
  // Every variable the app reads is set here, so a HOST, ORIGIN or DATA_DIR in the caller's shell can't leak in.
  const appVariables = [
    ...["ORIGIN", "HOST", "PORT", "ADMINS", "DATA_DIR", "SIGN_IN", "ACCESS_TEAM_DOMAIN", "ACCESS_AUD"],
    ...["AI_PROVIDER", "ANTHROPIC_API_KEY", "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"],
  ];
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !appVariables.includes(name)));
  const dataDirectory = await mkdtemp(path.join(directory, "smoke-data-"));
  const child = spawn(process.execPath, ["src/server.ts"], {
    cwd: directory,
    env: {
      ...inherited,
      ORIGIN: "http://localhost",
      HOST: "127.0.0.1",
      PORT: "0",
      ADMINS: "a@example.com",
      DATA_DIR: dataDirectory,
      SIGN_IN: "passkeys",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const exited = new Promise((resolve) => {
    child.once("exit", resolve);
    child.once("error", resolve);
  });
  try {
    const port = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Constellation Node app didn't start\n${output}`)), 30_000);
      const read = (chunk) => {
        output += chunk;
        const match = /listening on \S+:(\d+)\./.exec(output);
        if (match) resolve(Number(match[1]));
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      void exited.then((code) => reject(new Error(`Constellation Node app exited with ${code}\n${output}`)));
      void exited.finally(() => clearTimeout(timer));
    });
    const page = await fetch(`http://127.0.0.1:${port}/`);
    if (!page.ok || !/<div id="root">/.test(await page.text()))
      throw new Error(`Constellation Node app didn't serve the UI (${page.status})`);
    const nowhere = await fetch(`http://127.0.0.1:${port}/some/page`, { headers: { accept: "text/html" } });
    if (nowhere.status !== 404) throw new Error(`Constellation Node app answered ${nowhere.status} at an address without a page`);
    const reference = await fetch(`http://127.0.0.1:${port}/reference/`);
    if (!reference.ok || !(await reference.text()).includes("Constellation API")) {
      throw new Error(`Constellation Node app didn't serve the API reference (${reference.status})`);
    }
    const status = await fetch(`http://127.0.0.1:${port}/api/auth/status`);
    if (!status.ok || !status.headers.get("content-type")?.startsWith("application/json")) {
      throw new Error(`Constellation Node app /api/auth/status answered ${status.status}`);
    }
    if (!existsSync(path.join(dataDirectory, "constellation.sqlite"))) {
      throw new Error(`Constellation Node app didn't keep its data in DATA_DIR (${dataDirectory})`);
    }
  } finally {
    child.kill();
    await exited;
    await rm(dataDirectory, { recursive: true, force: true });
  }
}

async function writeConsumer(consumerDirectory, packedPackages) {
  const tarballDependencies = Object.fromEntries(
    packages.map(({ name }) => {
      const packed = packedPackages.get(name);
      if (packed === undefined) throw new Error(`missing packed package ${name}`);
      return [name, `file:${packed.tarballPath}`];
    }),
  );
  await writeFile(
    path.join(consumerDirectory, "package.json"),
    `${JSON.stringify(
      {
        private: true,
        type: "module",
        dependencies: {
          ...tarballDependencies,
          "@astrojs/node": "11.1.5",
          "@astrojs/react": "6.0.5",
          astro: "7.3.1",
          emdash: "1.6.0",
          react: "^19.0.0",
          "react-dom": "^19.0.0",
        },
        devDependencies: { "@types/react": "^19.0.0", "@types/react-dom": "^19.0.0", typescript: "^6.0.3" },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "pnpm-workspace.yaml"),
    `overrides:\n${packages.map(({ name }) => `  ${JSON.stringify(name)}: ${JSON.stringify(tarballDependencies[name])}`).join("\n")}\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "check-imports.mjs"),
    `${[...lowerPackageEntries, ...nodeSafeAstroEntries]
      .map(
        (specifier) =>
          `if (Object.keys(await import(${JSON.stringify(specifier)})).length === 0) throw new Error(${JSON.stringify(`${specifier} has no exports`)});`,
      )
      .join(
        "\n",
      )}\nconst { default: openapi } = await import("@cloudflare/polystella-emdash/openapi.json", { with: { type: "json" } });\nif (openapi.openapi !== "3.1.0") throw new Error("@cloudflare/polystella-emdash/openapi.json is not an OpenAPI 3.1 document");\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "astro.config.mjs"),
    `import polystella from "@cloudflare/polystella-astro";
import catalogAstro from "@cloudflare/polystella-astro/catalog/astro";
import { defineConfig } from "astro/config";

// Fails the build if the catalog context file reaches any client or server chunk, including prerender-only ones.
const contextFileNotShipped = {
  name: "context-file-not-shipped",
  generateBundle(_options, bundle) {
    for (const [file, output] of Object.entries(bundle)) {
      const source = output.type === "chunk" ? output.code : output.source;
      const text = typeof source === "string" ? source : new TextDecoder().decode(source);
      if (text.includes(${JSON.stringify(CONTEXT_SENTINEL)})) throw new Error(\`the catalog context file was bundled into \${file}\`);
    }
  },
};

export default defineConfig({
  integrations: [catalogAstro({ driftCheck: false }), polystella({ sourceDir: "./src/content", include: ["**/*.md"], dryRun: true })],
  vite: { plugins: [contextFileNotShipped] },
  i18n: { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
});
`,
  );
  await writeFile(
    path.join(consumerDirectory, "astro.emdash.config.mjs"),
    `import node from "@astrojs/node";
import react from "@astrojs/react";
import { polystellaEmdash } from "@cloudflare/polystella-emdash";
import { polystellaEmdashAstro } from "@cloudflare/polystella-emdash/astro";
import { defineConfig } from "astro/config";
import emdash, { local } from "emdash/astro";
import { sqlite } from "emdash/db";

const options = {
  provider: { kind: "workers-ai-binding", binding: "AI" },
  catalogs: {
    defaultLocale: "en-US",
    locales: {
      "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" },
      "pt-BR": { dictionary: { greeting: "Ola" }, filePath: "src/i18n/pt-BR.json" },
    },
  },
  models: { allowed: ["test"], defaults: "test" },
};

export default defineConfig({
  srcDir: "./emdash-src",
  output: "server",
  adapter: node({ mode: "standalone" }),
  integrations: [
    react(),
    emdash({
      database: sqlite({ url: "file:./emdash-smoke.db" }),
      storage: local({ directory: "./uploads", baseUrl: "/_emdash/api/media/file" }),
      plugins: [polystellaEmdash(options)],
    }),
    polystellaEmdashAstro(options),
  ],
  i18n: { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] },
});
`,
  );
  await writeFile(
    path.join(consumerDirectory, "tsconfig.json"),
    `${JSON.stringify(
      {
        extends: "astro/tsconfigs/strict",
        include: [".astro/types.d.ts", "src/**/*.ts", "src/**/*.d.ts"],
        exclude: ["src/emdash-entrypoints.ts"],
        compilerOptions: { noEmit: true },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "tsconfig.emdash.json"),
    `${JSON.stringify(
      {
        extends: "./tsconfig.json",
        include: ["src/emdash-entrypoints.ts"],
        exclude: [],
        compilerOptions: { types: ["@cloudflare/polystella-emdash/client"] },
      },
      null,
      2,
    )}\n`,
  );
  await mkdir(path.join(consumerDirectory, "src", "content", "docs"), { recursive: true });
  await mkdir(path.join(consumerDirectory, "src", "pages"), { recursive: true });
  await mkdir(path.join(consumerDirectory, "emdash-src", "pages"), { recursive: true });
  await writeFile(path.join(consumerDirectory, "emdash-src", "pages", "index.astro"), "<h1>EmDash runtime smoke</h1>\n");
  await writeFile(
    path.join(consumerDirectory, "src", "env.d.ts"),
    `/// <reference types="astro/client" />\n/// <reference types="@cloudflare/polystella-astro/client" />\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "src", "content.config.ts"),
    `import { polystellaCollections } from "@cloudflare/polystella-astro/content";\nimport { i18nLoader, i18nSchema } from "@cloudflare/polystella-astro/i18n";\nimport { defineCollection, z } from "astro:content";\nimport { glob } from "astro/loaders";\n\nconst docs = defineCollection({ loader: glob({ pattern: "**/*.md", base: "./src/content/docs" }), schema: z.object({ title: z.string() }) });\nexport const collections = { ...polystellaCollections({ source: { docs } }), i18n: defineCollection({ loader: i18nLoader(), schema: i18nSchema() }) };\n`,
  );
  await writeFile(path.join(consumerDirectory, "src", "content", "docs", "hello.md"), `---\ntitle: Hello\n---\n\n# Hello\n`);
  await mkdir(path.join(consumerDirectory, "src", "content", "i18n"), { recursive: true });
  await writeFile(path.join(consumerDirectory, "src", "content", "i18n", "en-US.json"), `{ "greeting": "Hello" }\n`);
  await writeFile(path.join(consumerDirectory, "src", "content", "i18n", "pt-BR.json"), `{ "greeting": "Ola" }\n`);
  await writeFile(
    path.join(consumerDirectory, "src", "content", "i18n", "en-US.context.json"),
    `{ "greeting": ${JSON.stringify(CONTEXT_SENTINEL)} }\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "src", "entrypoints.ts"),
    `import { jsonAdapter } from "@cloudflare/polystella-core/adapters";\nimport { buildPrompt, EMPTY_GLOSSARY, type Segment, type Translator } from "@cloudflare/polystella-core";\nimport { polystellaEmdash } from "@cloudflare/polystella-emdash";\nimport { createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers";\nimport { createAnthropicTranslator, type AnthropicTranslatorOptions } from "@cloudflare/polystella-core/providers/anthropic";\nimport { createWorkersAIBindingTranslator, type WorkersAIInput } from "@cloudflare/polystella-core/providers/workers-ai";\nimport { polystellaCollections } from "@cloudflare/polystella-astro/content";\nimport { getTranslations } from "@cloudflare/polystella-astro/i18n";\nimport { useTranslations } from "@cloudflare/polystella-astro/react";\nimport { localizedHref } from "@cloudflare/polystella-astro/runtime";\nimport { polystellaMiddleware } from "@cloudflare/polystella-astro/runtime/middleware";\nimport { defaultLocale } from "polystella:runtime-config";\n\nconst segment: Segment = { id: "body:0", text: "Hello" };\nconst prompt = buildPrompt({ segments: [segment], glossary: EMPTY_GLOSSARY, sourceLocale: "en-US", targetLocale: "pt-BR" });\nconst input: WorkersAIInput = { messages: [{ role: "user", content: prompt.userPrompt }], max_tokens: 64 };\nconst bindingTranslator: Translator = createWorkersAIBindingTranslator({ modelId: "test", maxTokens: 64, run: async () => ({ response: "Ola" }) });\nconst httpTranslator: Translator = createWorkersAIHttpTranslator({ accountId: "test", apiToken: "test", modelId: "test", maxTokens: 64 });\nconst anthropicOptions: AnthropicTranslatorOptions = { apiKey: "test", modelId: "test", maxTokens: 64 };\nconst anthropicTranslator: Translator = createAnthropicTranslator(anthropicOptions);\nconst emdashPlugin = polystellaEmdash({ provider: { kind: "workers-ai-binding", binding: "AI" }, catalogs: { defaultLocale: "en-US", locales: { "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" } } }, models: { allowed: ["test"], defaults: { default: "test" } } });\n\nexport const typedEntrypoints = [jsonAdapter, prompt, input, bindingTranslator, httpTranslator, anthropicTranslator, emdashPlugin, polystellaCollections, getTranslations, useTranslations, localizedHref, polystellaMiddleware, defaultLocale];\n`,
  );
  await writeFile(
    path.join(consumerDirectory, "src", "emdash-entrypoints.ts"),
    `import type { TranslateFn } from "@cloudflare/polystella-emdash/client";

export function explicitLocaleTranslator(locals: App.Locals, locale: string): Promise<TranslateFn> {
  return locals.buildCatalogTranslator(locale);
}
`,
  );
  await writeFile(
    path.join(consumerDirectory, "src", "catalog-entrypoints.ts"),
    `import { buildTranslateFn, type CatalogDictionary } from "@cloudflare/polystella-core/catalog";
import { extractTokens } from "@cloudflare/polystella-core/catalog/translate";

const dictionary: CatalogDictionary = { greeting: "Hello, {{name}}" };
export const translated = buildTranslateFn(dictionary)("greeting", { name: "world" });
export const tokens = extractTokens(dictionary.greeting ?? "");
`,
  );
  await writeFile(
    path.join(consumerDirectory, "src", "pages", "index.astro"),
    `---\nimport { getTranslations } from "@cloudflare/polystella-astro/i18n";\nimport { useTranslations } from "@cloudflare/polystella-astro/react";\nimport { localizedHref } from "@cloudflare/polystella-astro/runtime";\nimport { polystellaMiddleware } from "@cloudflare/polystella-astro/runtime/middleware";\n\nconst surfaces = [getTranslations, useTranslations, localizedHref, polystellaMiddleware];\nconst t = await getTranslations("en-US");\n---\n<html><body><a href={localizedHref("/", "pt-BR")} data-surfaces={surfaces.length}>Installed PolyStella</a><p>{t("greeting")} {Astro.locals.t("greeting")}</p></body></html>\n`,
  );
}

async function assertTarballInstall(consumerDirectory, packedPackages) {
  const lockfile = await readFile(path.join(consumerDirectory, "pnpm-lock.yaml"), "utf8");
  const consumerLocation = await realpath(consumerDirectory);
  for (const packageInfo of packages) {
    const packed = packedPackages.get(packageInfo.name);
    if (packed === undefined) throw new Error(`missing packed package ${packageInfo.name}`);
    const tarballName = path.basename(packed.tarballPath);
    if (!new RegExp(`file:[^\\n]*${escapeRegExp(tarballName)}`).test(lockfile))
      throw new Error(`${packageInfo.name}: lockfile does not reference ${tarballName}`);

    const installedManifestPath = path.join(consumerDirectory, "node_modules", ...packageInfo.name.split("/"), "package.json");
    const installedLocation = await realpath(path.dirname(installedManifestPath));
    const relativeLocation = path.relative(consumerLocation, installedLocation);
    if (relativeLocation.startsWith("..") || path.isAbsolute(relativeLocation)) {
      throw new Error(`${packageInfo.name}: installed outside temporary consumer at ${installedLocation}`);
    }
    const installedManifest = JSON.parse(await readFile(installedManifestPath, "utf8"));
    assertEqual(`${packageInfo.name} installed manifest`, installedManifest, packed.manifest);
  }
}

function assertManifest(packageInfo, manifest, files) {
  assertEqual(`${packageInfo.name} packed name`, manifest.name, packageInfo.name);
  assertEqual(`${packageInfo.name} exports`, Object.keys(manifest.exports ?? {}).sort(), [...packageInfo.exports].sort());
  if (JSON.stringify(manifest).includes("workspace:")) throw new Error(`${packageInfo.name}: packed manifest contains a workspace: range`);
  for (const target of exportTargets(manifest.exports)) {
    const file = `package/${target.replace(/^\.\//, "")}`;
    if (!files.has(file)) throw new Error(`${packageInfo.name}: export target ${target} is missing from tarball`);
  }
}

function assertSourceManifest(packageInfo, manifest) {
  const actualInternalDependencies = Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith("@cloudflare/polystella"));
  assertEqual(
    `${packageInfo.name} source internal dependencies`,
    actualInternalDependencies.sort(),
    [...packageInfo.internalDependencies].sort(),
  );
  for (const dependency of packageInfo.internalDependencies) {
    assertEqual(`${packageInfo.name} source dependency ${dependency}`, manifest.dependencies?.[dependency], "workspace:^");
  }
}

function assertTarball(packageInfo, files) {
  const allowedTopLevel = new Set(packageInfo.allowedTopLevel);
  for (const [file, entry] of files) {
    if (!file.startsWith("package/")) throw new Error(`${packageInfo.name}: unexpected tar entry ${file}`);
    const relativePath = file.slice("package/".length);
    const pathSegments = relativePath.split("/");
    const normalizedPathSegments = pathSegments.map((segment) => segment.toLowerCase());
    if (!allowedTopLevel.has(pathSegments[0])) throw new Error(`${packageInfo.name}: ${relativePath} is outside the tar allowlist`);
    if (
      /(?:^|\/)[^/]+\.(?:test|spec)(?:-[^/]+)?\.[^/]+$/i.test(relativePath) ||
      /(?:^|\/)[^/]+\.snap$/i.test(relativePath) ||
      /(?:^|\/)[^/]+\.(?:key|p12|pem|pfx)$/i.test(relativePath) ||
      /(?:^|\/)(?:credentials?|private[-_.]?key|secrets?)\.(?:json|toml|txt|ya?ml)$/i.test(relativePath) ||
      /(?:^|\/)id_(?:dsa|ecdsa|ed25519|rsa)$/i.test(relativePath) ||
      /-----BEGIN (?:PRIVATE KEY|(?:DSA|EC|ENCRYPTED|OPENSSH|RSA) PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/.test(
        entry.contents.toString("utf8"),
      ) ||
      normalizedPathSegments.some(
        (segment) =>
          segment === "test" ||
          segment === "tests" ||
          segment === "__tests__" ||
          segment === "__fixtures__" ||
          segment === "__snapshots__" ||
          segment === "node_modules" ||
          segment === ".wrangler" ||
          segment.startsWith(".dev.vars") ||
          segment === ".env" ||
          segment.startsWith(".env."),
      )
    ) {
      throw new Error(`${packageInfo.name}: forbidden tar entry ${relativePath}`);
    }
  }
  for (const requiredFile of ["package.json", ...packageInfo.requiredFiles]) {
    if (!files.has(`package/${requiredFile}`)) throw new Error(`${packageInfo.name}: required file ${requiredFile} is missing`);
  }
  assertSourceMaps(packageInfo, files);
  if (packageInfo.executable !== undefined) {
    const executable = files.get(`package/${packageInfo.executable}`);
    if (executable === undefined) throw new Error(`${packageInfo.name}: executable ${packageInfo.executable} is missing`);
    if ((executable.mode & 0o111) === 0) throw new Error(`${packageInfo.name}: ${packageInfo.executable} is not executable`);
    if (!executable.contents.toString("utf8").startsWith("#!/usr/bin/env node\n")) {
      throw new Error(`${packageInfo.name}: ${packageInfo.executable} has no Node shebang`);
    }
  }
}

// The API reference is built apart from the package, so no operation or named type may be left without its page. A type's page
// is the only place that shows the fields inside a map, such as one locale's result.
async function assertReferencePages(packageInfo, files) {
  const openapi = JSON.parse(await readFile(path.join(packageInfo.directory, packageInfo.openapi), "utf8"));
  const operations = Object.values(openapi.paths).flatMap((methods) => Object.values(methods).map(({ operationId }) => operationId));
  const types = Object.keys(openapi.components.schemas).map((name) => `schemas/${name}`);
  for (const name of [...operations.filter(Boolean), ...types]) {
    const page = `dist/ui/reference/${name}/index.html`;
    if (!files.has(`package/${page}`)) throw new Error(`${packageInfo.name}: ${page} is missing`);
  }
  for (const [file, { contents }] of files) {
    if (!file.startsWith("package/dist/ui/reference/") || !file.endsWith(".html")) continue;
    const html = contents.toString("utf8");
    if (!html.includes('<head><meta http-equiv="content-security-policy"')) {
      throw new Error(`${packageInfo.name}: ${file.slice("package/".length)} has no security policy`);
    }
    assertPolicy(`${packageInfo.name}: ${file.slice("package/".length)}`, html);
  }
}

// A typed key stays on the installation only while the policy allows nothing else, so any other change to it fails.
// The browser blocks an inline script or style that changed after the policy was written, so each needs its hash.
function assertPolicy(page, html) {
  const expected =
    "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'";
  const policy = /<meta http-equiv="content-security-policy" content="([^"]*)"/.exec(html)?.[1] ?? "";
  if (policy.replace(/ ('sha256-[^']*'|(?=;))/g, "") !== expected) {
    throw new Error(`${page} has a security policy other than the expected one`);
  }
  for (const tag of ["script", "style"]) {
    const directive = policy.split("; ").find((part) => part.startsWith(`${tag}-src `)) ?? "";
    for (const [, body] of html.matchAll(new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}>`, "g"))) {
      if (body && !directive.includes(`'sha256-${createHash("sha256").update(body).digest("base64")}'`)) {
        throw new Error(`${page} has an inline ${tag} without its hash in the security policy`);
      }
    }
  }
}

function assertSourceMaps(packageInfo, files) {
  const emittedFiles = [...files.keys()].filter(
    (file) =>
      file.startsWith("package/dist/") &&
      (file.endsWith(".js") || file.endsWith(".d.ts")) &&
      (packageInfo.prebuiltDirectory === undefined || !file.startsWith(`package/${packageInfo.prebuiltDirectory}`)),
  );
  for (const emittedFile of emittedFiles) {
    const mapFile = `${emittedFile}.map`;
    const mapEntry = files.get(mapFile);
    if (mapEntry === undefined) throw new Error(`${packageInfo.name}: ${mapFile.slice(8)} is missing`);

    const sourceMap = JSON.parse(mapEntry.contents.toString("utf8"));
    if (
      sourceMap.version !== 3 ||
      !Array.isArray(sourceMap.sources) ||
      sourceMap.sources.length === 0 ||
      !sourceMap.sources.every((source) => typeof source === "string") ||
      (sourceMap.sourceRoot !== undefined && typeof sourceMap.sourceRoot !== "string")
    ) {
      throw new Error(`${packageInfo.name}: ${mapFile.slice(8)} has invalid sources`);
    }
    const mapDirectory = path.posix.dirname(mapFile.slice("package/".length));
    const sourceRoot = typeof sourceMap.sourceRoot === "string" ? sourceMap.sourceRoot : "";
    for (const source of sourceMap.sources) {
      const resolvedSource = path.posix.normalize(path.posix.join(mapDirectory, sourceRoot, source));
      if (resolvedSource.startsWith("../") || !files.has(`package/${resolvedSource}`)) {
        throw new Error(`${packageInfo.name}: ${mapFile.slice(8)} references missing source ${resolvedSource}`);
      }
    }
  }
}

function exportTargets(value) {
  if (typeof value === "string") return value.startsWith("./") ? [value] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(exportTargets);
}

function readTarball(compressed) {
  const archive = gunzipSync(compressed);
  const files = new Map();
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const mode = Number.parseInt(readTarString(header, 100, 8).trim() || "0", 8);
    const size = Number.parseInt(readTarString(header, 124, 12).trim() || "0", 8);
    if (!Number.isFinite(mode)) throw new Error(`invalid tar mode for ${name}`);
    if (!Number.isFinite(size)) throw new Error(`invalid tar size for ${name}`);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const start = offset + 512;
    files.set(fullName, { contents: archive.subarray(start, start + size), mode });
    offset = start + Math.ceil(size / 512) * 512;
  }
  return files;
}

function readTarString(buffer, offset, length) {
  const end = buffer.indexOf(0, offset);
  return buffer.toString("utf8", offset, end === -1 || end > offset + length ? offset + length : end);
}

function assertEqual(label, actual, expected) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${label} mismatch\nactual:   ${JSON.stringify(actual)}\nexpected: ${JSON.stringify(expected)}`);
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function cleanup() {
  cleanupPromise ??= (async () => {
    await cleanupCommands();
    if (temporaryRoot !== undefined) await rm(temporaryRoot, { recursive: true, force: true });
  })();
  return cleanupPromise;
}

async function fail(error, exitCode) {
  if (handlingFailure) return;
  handlingFailure = true;
  if (error !== undefined) console.error(error);
  await cleanup();
  process.exitCode = exitCode;
}
