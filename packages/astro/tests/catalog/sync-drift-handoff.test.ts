import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { loadCatalogOptions } from "@cloudflare/polystella-core/cli/config";

import { catalogAstro } from "../../src/catalog/astro.js";
import { runSyncUi } from "../../src/cli/sync-ui.js";
import { loadAndCheckDrift } from "../../src/i18n/drift.js";

/**
 * Real Core `sync-ui` writer -> real drift loader -> real Astro catalog setup, in a temp project.
 * Nothing is mocked except Astro's hook context.
 */

const SCHEMA = "https://inlang.com/schema/inlang-message-format";
const LOCALES = ["en", "de", "fr"];

async function createProject(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "polystella-sync-drift-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "astro.config.mjs"),
    `export default { i18n: { defaultLocale: "en", locales: ${JSON.stringify(LOCALES)} } };\n`,
    "utf8",
  );
  await writeFile(
    path.join(root, "polystella.config.mjs"),
    `export default { catalog: { ignoreKeys: ["\\\\$schema", "plural", "nav\\\\.internal"] } };\n`,
    "utf8",
  );
  await mkdir(path.join(root, "src", "i18n"), { recursive: true });
  for (const [name, contents] of Object.entries(files)) await writeFile(path.join(root, "src", "i18n", name), contents, "utf8");
  return root;
}

const read = (root: string, locale: string) => readFile(path.join(root, "src", "i18n", `${locale}.json`), "utf8");

async function sync(root: string, check = false): Promise<number> {
  return runSyncUi({ check, help: false, base: "./src/i18n" }, { cwd: root, log: vi.fn(), err: vi.fn() });
}

async function drift(root: string) {
  const { ignoreKey, messageSyntax } = await loadCatalogOptions(root);
  return loadAndCheckDrift({ rootDir: root, baseDir: "./src/i18n", locales: LOCALES, defaultLocale: "en", ignoreKey, messageSyntax });
}

async function runAstroSetup(root: string): Promise<{ virtualSource: string; warnings: string[] }> {
  const cacheDir = path.join(root, ".astro");
  const warnings: string[] = [];
  let virtualSource = "";
  const setup = catalogAstro({ baseDir: "./src/i18n" }).hooks["astro:config:setup"];
  if (setup === undefined) throw new Error("missing config setup hook");
  await (setup as (ctx: unknown) => Promise<void>)({
    config: {
      root: pathToFileURL(root + path.sep),
      cacheDir: pathToFileURL(cacheDir + path.sep),
      i18n: { defaultLocale: "en", locales: LOCALES },
    },
    logger: { info: () => {}, warn: (message: string) => warnings.push(message), error: () => {}, debug: () => {} },
    addMiddleware: () => {},
    updateConfig: (update: { vite?: { plugins?: Array<{ load?: (id: string) => unknown }> } }) => {
      for (const plugin of update.vite?.plugins ?? []) {
        const source = plugin.load?.("\0polystella:catalog");
        if (typeof source === "string") virtualSource = source;
      }
    },
  });
  return { virtualSource, warnings };
}

describe("sync-ui -> drift loader -> catalogAstro setup", () => {
  it("nested catalog: keeps metadata and ignored entries, fails only on expected placeholders, then passes once filled", async () => {
    const root = await createProject({
      "en.json": JSON.stringify({
        $schema: SCHEMA,
        nav: {
          i18n_group_title: "Navigation",
          home: "Home",
          about: "About",
          spacer: "",
          internal: { debug: "Debug" },
        },
        cta: { i18n_group_title: "Calls to action", buy: "Buy now" },
        plural: [{ match: { "count=one": "One" } }],
      }),
      "de.json": `{\n  "$schema": "${SCHEMA}",\n  "nav": {\n    "i18n_group_title": "Navigation (DE)",\n    "home": "Start",\n    "stale": "Alt",\n    "internal": {\n      "keep": "Behalten"\n    }\n  },\n  "plural": [{ "match": { "count=one": "Eins" } }]\n}\n`,
    });

    const deBefore = await read(root, "de");
    expect(await sync(root, true)).toBe(2);
    expect(await read(root, "de")).toBe(deBefore);
    await expect(read(root, "fr")).rejects.toThrow(/ENOENT/);
    expect(await sync(root)).toBe(0);
    expect(await sync(root, true)).toBe(0);

    const de = JSON.parse(await read(root, "de")) as Record<string, Record<string, unknown> | unknown[]>;
    expect(Object.keys(de)).toEqual(["$schema", "nav", "cta", "plural"]);
    expect(de.nav).toEqual({
      i18n_group_title: "Navigation (DE)",
      home: "Start",
      about: "",
      spacer: "",
      internal: { keep: "Behalten" },
    });
    expect(de.cta).toEqual({ i18n_group_title: "Calls to action", buy: "" });
    expect(de.plural).toEqual([{ match: { "count=one": "Eins" } }]);

    expect(JSON.parse(await read(root, "fr"))).toEqual({
      $schema: SCHEMA,
      nav: { i18n_group_title: "Navigation", home: "", about: "", spacer: "" },
      cta: { i18n_group_title: "Calls to action", buy: "" },
    });

    // The empty source value `nav.spacer` is an intentional blank, never a placeholder.
    const afterSync = await drift(root);
    expect(afterSync.ok).toBe(false);
    expect(afterSync.messageIssues).toEqual([]);
    expect(afterSync.issues).toEqual([
      { locale: "de", missing: [], extra: [], emptyPlaceholders: ["cta.buy", "nav.about"], missingFile: false },
      { locale: "fr", missing: [], extra: [], emptyPlaceholders: ["cta.buy", "nav.about", "nav.home"], missingFile: false },
    ]);
    await expect(runAstroSetup(root)).rejects.toThrow(/Empty placeholders in de\.json[^\n]*cta\.buy, nav\.about/);

    const fill = async (locale: string, values: Record<string, string>) => {
      let text = await read(root, locale);
      for (const [key, value] of Object.entries(values)) text = text.replace(`"${key}": ""`, `"${key}": ${JSON.stringify(value)}`);
      await writeFile(path.join(root, "src", "i18n", `${locale}.json`), text, "utf8");
    };
    await fill("de", { about: "Über uns", buy: "Jetzt kaufen" });
    await fill("fr", { home: "Accueil", about: "À propos", buy: "Acheter" });

    expect(await drift(root)).toEqual({ ok: true, issues: [], messageIssues: [] });
    const { virtualSource, warnings } = await runAstroSetup(root);
    expect(warnings).toEqual([]);
    expect(virtualSource).toContain('compileIgnoreKeys(["\\\\$schema","plural","nav\\\\.internal"])');
    expect(virtualSource).toContain('export const locales = ["en","de","fr"]');
    expect(await sync(root, true)).toBe(0);

    // Metadata is not part of the key set: a target without `$schema` or group titles is not drift.
    const bare = JSON.parse(await read(root, "de")) as Record<string, Record<string, unknown>>;
    delete bare.$schema;
    for (const group of [bare.nav, bare.cta]) if (group !== undefined) delete group.i18n_group_title;
    await writeFile(path.join(root, "src", "i18n", "de.json"), JSON.stringify(bare, null, 2), "utf8");
    expect(await drift(root)).toEqual({ ok: true, issues: [], messageIssues: [] });
  });

  it("flat catalog: keeps section layout and ignored entries, fails only on expected placeholders, then passes once filled", async () => {
    const root = await createProject({
      "en.json": `{\n  "$schema": "${SCHEMA}",\n  "nav.home": "Home",\n  "nav.blank": "",\n\n  "cta.buy": "Buy {{item}}",\n  "plural": [{ "match": {} }]\n}\n`,
      "de.json": `{\n  "$schema": "${SCHEMA}",\n  "nav.home": "Start",\n  "gone": "Weg",\n  "plural": [{ "match": { "x": "y" } }]\n}\n`,
    });

    expect(await sync(root)).toBe(0);
    expect(await read(root, "de")).toBe(
      `{\n  "$schema": "${SCHEMA}",\n  "nav.home": "Start",\n  "nav.blank": "",\n\n  "cta.buy": "",\n  "plural": [\n    {\n      "match": {\n        "x": "y"\n      }\n    }\n  ]\n}\n`,
    );
    expect(await read(root, "fr")).toBe(`{\n  "$schema": "${SCHEMA}",\n  "nav.home": "",\n  "nav.blank": "",\n\n  "cta.buy": ""\n}\n`);

    const afterSync = await drift(root);
    expect(afterSync.issues).toEqual([
      { locale: "de", missing: [], extra: [], emptyPlaceholders: ["cta.buy"], missingFile: false },
      { locale: "fr", missing: [], extra: [], emptyPlaceholders: ["cta.buy", "nav.home"], missingFile: false },
    ]);
    await expect(runAstroSetup(root)).rejects.toThrow(/Empty placeholders in fr\.json[^\n]*cta\.buy, nav\.home/);

    const de = (await read(root, "de")).replace('"cta.buy": ""', '"cta.buy": "Kaufe {{item}}"');
    const fr = (await read(root, "fr"))
      .replace('"nav.home": ""', '"nav.home": "Accueil"')
      .replace('"cta.buy": ""', '"cta.buy": "Acheter {{item}}"');
    await writeFile(path.join(root, "src", "i18n", "de.json"), de, "utf8");
    await writeFile(path.join(root, "src", "i18n", "fr.json"), fr, "utf8");

    expect(await drift(root)).toEqual({ ok: true, issues: [], messageIssues: [] });
    const { warnings } = await runAstroSetup(root);
    expect(warnings).toEqual([]);
    expect(await sync(root, true)).toBe(0);
    expect(await read(root, "de")).toBe(de);
  });

  it("drift reports keys added or removed by hand after a sync, and setup rejects them", async () => {
    const root = await createProject({ "en.json": `{\n  "a": "A",\n  "b": "B"\n}\n`, "de.json": `{\n  "a": "Ä",\n  "b": "Bé"\n}\n` });
    expect(await sync(root)).toBe(0);
    await writeFile(path.join(root, "src", "i18n", "de.json"), `{\n  "a": "Ä",\n  "b": "Bé",\n  "zzz": "x"\n}\n`, "utf8");
    await writeFile(path.join(root, "src", "i18n", "fr.json"), `{\n  "a": "À"\n}\n`, "utf8");

    expect((await drift(root)).issues).toEqual([
      { locale: "de", missing: [], extra: ["zzz"], emptyPlaceholders: [], missingFile: false },
      { locale: "fr", missing: ["b"], extra: [], emptyPlaceholders: [], missingFile: false },
    ]);
    await expect(runAstroSetup(root)).rejects.toThrow(/Extra keys in de\.json[^\n]*zzz[\s\S]*Missing keys in fr\.json: b/);
    expect(await sync(root)).toBe(0);
    expect((await drift(root)).issues).toEqual([{ locale: "fr", missing: [], extra: [], emptyPlaceholders: ["b"], missingFile: false }]);
  });

  it("flat catalog: ignored object and target-only ignored entries survive, $schema moves first, and only the expected placeholder remains", async () => {
    const root = await createProject({
      "en.json": `{\n  "nav.home": "Home",\n  "meta": { "owner": "docs" },\n  "$schema": "${SCHEMA}"\n}\n`,
      "de.json": `{\n  "nav.home": "Start",\n  "meta": { "owner": "team-de" },\n  "plural": [{ "match": {} }]\n}\n`,
    });
    await writeFile(
      path.join(root, "polystella.config.mjs"),
      `export default { catalog: { ignoreKeys: ["\\\\$schema", "plural", "meta"] } };\n`,
      "utf8",
    );

    expect(await sync(root)).toBe(0);
    expect(JSON.parse(await read(root, "de"))).toEqual({
      $schema: SCHEMA,
      "nav.home": "Start",
      meta: { owner: "team-de" },
      plural: [{ match: {} }],
    });
    expect(Object.keys(JSON.parse(await read(root, "de")) as object)[0]).toBe("$schema");
    expect(JSON.parse(await read(root, "fr"))).toEqual({ $schema: SCHEMA, "nav.home": "" });

    expect((await drift(root)).issues).toEqual([
      { locale: "fr", missing: [], extra: [], emptyPlaceholders: ["nav.home"], missingFile: false },
    ]);
    expect(await sync(root, true)).toBe(0);
  });

  it("an inlang array entry without catalog.ignoreKeys is rejected by setup", async () => {
    const root = await createProject({
      "en.json": JSON.stringify({ a: "A", plural: [{ match: {} }] }),
    });
    await writeFile(path.join(root, "polystella.config.mjs"), "export default {};\n", "utf8");
    await expect(runAstroSetup(root)).rejects.toThrow(/got array/);
  });
});
