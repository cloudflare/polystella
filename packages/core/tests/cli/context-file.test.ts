import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { compileIgnoreKeys } from "../../src/catalog/flatten.js";
import { loadCatalogContext } from "../../src/cli/context-file.js";

const BASE = "src/content/i18n";

async function project(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "polystella-context-file-"));
  await mkdir(path.join(root, BASE), { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), contents, "utf8");
  }
  return root;
}

function load(rootDir: string, contextFile?: string, baseDir = BASE) {
  return loadCatalogContext({ rootDir, baseDir, defaultLocale: "en", contextFile });
}

describe("loadCatalogContext", () => {
  it("reads <defaultLocale>.context.json beside the source, nested and dotted hints keyed like the catalog", async () => {
    const root = await project({
      [`${BASE}/en.context.json`]: JSON.stringify({
        nav: { i18n_group_title: "Not a hint", home: "Link to the home page" },
        "nav.about": "Link to the about page",
        cta: { signup: "Button label" },
      }),
    });
    expect(await load(root)).toEqual({
      file: `${BASE}/en.context.json`,
      hints: { "nav.home": "Link to the home page", "nav.about": "Link to the about page", "cta.signup": "Button label" },
    });
  });

  it("returns undefined when there is no context file and none is configured", async () => {
    expect(await load(await project({}))).toBeUndefined();
  });

  it("reads only catalog.contextFile when set, never merging the file beside the source", async () => {
    const root = await project({
      [`${BASE}/en.context.json`]: JSON.stringify({ nav: { about: "From the automatic file" } }),
      "hints/ui.json": JSON.stringify({ nav: { home: "From the configured file" } }),
    });
    expect(await load(root, "hints/ui.json")).toEqual({
      file: "hints/ui.json",
      hints: { "nav.home": "From the configured file" },
    });
  });

  it("fails when catalog.contextFile does not exist", async () => {
    await expect(load(await project({}), "hints/missing.json")).rejects.toThrow(
      "catalog.contextFile hints/missing.json does not exist (paths are relative to the project root).",
    );
  });

  it("refuses a configured file in a catalog directory unless it is named *.context.json", async () => {
    const root = await project({ [`${BASE}/hints.json`]: "{}", [`${BASE}/..hints.json`]: "{}", [`${BASE}/ui.context.json`]: "{}" });
    const refused = "is in the catalog directory, where it would be loaded as a locale";
    await expect(load(root, `${BASE}/hints.json`)).rejects.toThrow(`catalog.contextFile ${BASE}/hints.json ${refused}`);
    await expect(load(root, `${BASE}/..hints.json`)).rejects.toThrow(refused);
    // The default `i18nLoader()` directory, even when translate-ui runs with another --base.
    await expect(load(root, `${BASE}/hints.json`, "custom/i18n")).rejects.toThrow(refused);
    await expect(load(root, `${BASE}/ui.context.json`)).resolves.toMatchObject({ file: `${BASE}/ui.context.json` });
  });

  it("rejects malformed files, naming the file and the key", async () => {
    const cases: Array<[string, string]> = [
      ["{ nav: ", `context file ${BASE}/en.context.json is not valid JSON`],
      ['["a"]', `context file ${BASE}/en.context.json must be a JSON object`],
      ['{ "nav": { "home": 1 } }', `context file ${BASE}/en.context.json: catalog value at "nav.home" must be a string`],
      ['{ "nav": { "home": null } }', `context file ${BASE}/en.context.json: catalog value at "nav.home" must be a string`],
      [
        '{ "nav": { "home": "a" }, "nav.home": "b" }',
        `context file ${BASE}/en.context.json: catalog key "nav.home" is defined more than once`,
      ],
    ];
    for (const [contents, message] of cases) {
      await expect(load(await project({ [`${BASE}/en.context.json`]: contents }))).rejects.toThrow(message);
    }
  });

  it("skips catalog.ignoreKeys keys and accepts blank hints", async () => {
    const root = await project({
      [`${BASE}/en.context.json`]: JSON.stringify({ $schema: { anything: 1 }, "legacy.old": "Ignored", nav: { home: "" } }),
    });
    const result = await loadCatalogContext({
      rootDir: root,
      baseDir: BASE,
      defaultLocale: "en",
      ignoreKey: compileIgnoreKeys(["\\$schema", "legacy\\..*"]),
    });
    expect(result).toEqual({ file: `${BASE}/en.context.json`, hints: { "nav.home": "" } });
  });

  it("reads an absolute catalog.contextFile outside the project root", async () => {
    const elsewhere = await project({ "shared/hints.json": JSON.stringify({ nav: { home: "Shared hint" } }) });
    const root = await project({});
    const result = await load(root, path.join(elsewhere, "shared/hints.json"));
    expect(result).toEqual({ file: path.join(elsewhere, "shared/hints.json"), hints: { "nav.home": "Shared hint" } });
  });
});
