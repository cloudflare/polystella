import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { flattenCatalog, type CatalogSource } from "@cloudflare/polystella-core/catalog";
import { runCatalogCommand } from "@cloudflare/polystella-core/cli/run-command";
import { describe, expect, it } from "vitest";

import {
  applyCatalogOverrides,
  catalogGroupTitles,
  catalogOverrideId,
  catalogOverrideState,
  flattenEmdashCatalogs,
  serializeCatalog,
  usableOverrides,
  type CatalogOverride,
} from "../src/catalog.js";
import { validatePolystellaEmdashOptions, type PolystellaEmdashOptions } from "../src/index.js";
import { catalogIgnoreKey } from "../src/server/options.js";

function override(key: string, value: string, locale = "ja-JP"): CatalogOverride {
  return { locale, key, value, updatedAt: "2026-09-02T00:00:00.000Z", updatedBy: "user-1" };
}

describe("catalog overrides", () => {
  it("uses an unambiguous locale-and-key document id", () => {
    expect(catalogOverrideId("ja-JP", "nav.home")).toBe('["ja-JP","nav.home"]');
  });

  it("derives active, synced, and missing states from deployed values", () => {
    const dictionary = { synced: "Same", active: "Old" };
    expect(catalogOverrideState(dictionary, override("synced", "Same"))).toBe("synced");
    expect(catalogOverrideState(dictionary, override("active", "New"))).toBe("active");
    expect(catalogOverrideState(dictionary, override("missing", "New"))).toBe("missing");
    expect(catalogOverrideState(dictionary, override("__proto__", "Safe"))).toBe("missing");
  });

  it("applies overrides without mutating the deployment dictionary", () => {
    const dictionary = { first: "One", second: "Two" };
    const result = applyCatalogOverrides("ja-JP", dictionary, [override("second", "Ni"), override("first", "Ichi")]);

    expect(result).toEqual({ first: "Ichi", second: "Ni" });
    expect(dictionary).toEqual({ first: "One", second: "Two" });
    expect(serializeCatalog("ja-JP", dictionary, [override("second", "Ni")])).toBe('{\n  "first": "One",\n  "second": "Ni"\n}\n');
  });

  it("preserves nested catalog structure and group titles", () => {
    const source = { nav: { i18n_group_title: "Navigation", home: "Home" } };
    expect(serializeCatalog("ja-JP", { "nav.home": "ホーム" }, [override("nav.home", "家")], source)).toBe(
      '{\n  "nav": {\n    "i18n_group_title": "Navigation",\n    "home": "家"\n  }\n}\n',
    );
  });

  it("extracts top-level group titles from nested sources", () => {
    const source = { nav: { i18n_group_title: "Navigation", home: "Home" }, site: { title: "X" }, plain: "Flat" };
    expect(catalogGroupTitles(source)).toEqual([
      { key: "nav", title: "Navigation" },
      { key: "site", title: null },
    ]);
    expect(catalogGroupTitles({ plain: "Flat" })).toEqual([]);
  });

  it("rejects mixed locales and duplicate keys", () => {
    expect(() => applyCatalogOverrides("ja-JP", {}, [override("key", "Value", "en-US")])).toThrow("does not match");
    expect(() => applyCatalogOverrides("ja-JP", {}, [override("key", "One"), override("key", "Two")])).toThrow("duplicate override");
  });

  it("supports object-prototype keys and deterministic new-key order", () => {
    const overrides = [override("z", "Last"), override("__proto__", "Safe"), override("a", "First")];
    const result = applyCatalogOverrides("ja-JP", {}, overrides);

    expect(Object.hasOwn(result, "__proto__")).toBe(true);
    expect(result.__proto__).toBe("Safe");
    expect(serializeCatalog("ja-JP", {}, overrides)).toBe('{\n  "__proto__": "Safe",\n  "a": "First",\n  "z": "Last"\n}\n');
  });
});

describe("catalog export round trip", () => {
  const schema = "https://inlang.com/schema/inlang-message-format";
  const variants = [{ match: { "count=one": "x" } }];
  const catalog = { ignoreKeys: ["\\$schema", "internal", "nav\\.secret"] };
  const ignoreKey = catalogIgnoreKey({ catalog });

  const source = {
    $schema: schema,
    title: "Site",
    nav: { i18n_group_title: "Navigation", home: "Home", secret: variants, menu: { open: "Open", close: "Close" } },
    internal: { i18n_group_title: "Internal", flag: variants },
    footer: { i18n_group_title: "Footer", legal: "Legal", extra: "Extra" },
  } as unknown as CatalogSource;
  // The locale file lacks `footer.extra`, has its own group title and keeps different ignored values.
  const locale = {
    $schema: schema,
    title: "Site FR",
    nav: { i18n_group_title: "Navigation FR", home: "Accueil", secret: [{ match: {} }], menu: { open: "Ouvrir", close: "Fermer" } },
    internal: { i18n_group_title: "Interne", flag: [{ match: { "count=one": "y" } }] },
    footer: { i18n_group_title: "Pied", legal: "Mentions" },
  } as unknown as CatalogSource;
  const overrides = [
    override("nav.menu.open", "Déployer", "fr-FR"),
    override("footer.extra", "Plus", "fr-FR"),
    override("title", "Site FR!", "fr-FR"),
  ];

  const exportJson = () => serializeCatalog("fr-FR", flattenCatalog(locale, ignoreKey), overrides, locale, ignoreKey, source);
  const effective = (value: unknown) => flattenCatalog(value, ignoreKey);

  it("flattens the exported JSON to the deployed dictionary plus overrides", () => {
    const exported = JSON.parse(exportJson()) as unknown;
    expect(effective(exported)).toEqual({
      title: "Site FR!",
      "nav.home": "Accueil",
      "nav.menu.open": "Déployer",
      "nav.menu.close": "Fermer",
      "footer.legal": "Mentions",
      "footer.extra": "Plus",
    });
    expect(effective(exported)).toEqual(applyCatalogOverrides("fr-FR", effective(locale), overrides));
  });

  it("keeps ignored entries and group labels from the deployed file, and hides ignored groups", () => {
    const exported = JSON.parse(exportJson()) as Record<string, Record<string, unknown>>;
    expect(exported.$schema).toBe(schema);
    expect(exported.internal).toEqual({ i18n_group_title: "Interne", flag: [{ match: { "count=one": "y" } }] });
    expect(exported.nav?.secret).toEqual([{ match: {} }]);
    expect(exported.nav?.i18n_group_title).toBe("Navigation FR");
    expect(exported.footer?.i18n_group_title).toBe("Pied");
    expect(Object.keys(exported)[0]).toBe("$schema");
    expect(catalogGroupTitles(exported as CatalogSource, ignoreKey)).toEqual([
      { key: "footer", title: "Pied" },
      { key: "nav", title: "Navigation FR" },
    ]);
  });

  it("is accepted by options validation and flattens to the same dictionary", () => {
    const exported = JSON.parse(exportJson()) as CatalogSource;
    const options: PolystellaEmdashOptions = {
      provider: { kind: "workers-ai-binding", binding: "AI" },
      catalog,
      catalogs: {
        defaultLocale: "en-US",
        locales: {
          "en-US": { dictionary: source, filePath: "src/i18n/en-US.json" },
          "fr-FR": { dictionary: exported, filePath: "src/i18n/fr-FR.json" },
        },
      },
      models: { allowed: ["model-a"], defaults: "model-a" },
    };

    expect(() => validatePolystellaEmdashOptions(options)).not.toThrow();
    expect(() => validatePolystellaEmdashOptions({ ...options, catalog: undefined })).toThrow("got array");
    const flat = flattenEmdashCatalogs(options, ignoreKey);
    expect(flat.catalogs.locales["fr-FR"]?.dictionary).toEqual(applyCatalogOverrides("fr-FR", effective(locale), overrides));
    expect(usableOverrides(flat, "fr-FR", overrides)).toEqual(overrides);
  });

  it("is stable when the export is deployed and exported again", () => {
    const first = exportJson();
    const deployed = JSON.parse(first) as CatalogSource;
    expect(serializeCatalog("fr-FR", effective(deployed), overrides, deployed, ignoreKey, source)).toBe(first);
  });

  it("round-trips a flat catalog with an ignored schema", () => {
    const flatLocale = { $schema: schema, greeting: "Bonjour", bye: "Salut" };
    const json = serializeCatalog(
      "fr-FR",
      { greeting: "Bonjour", bye: "Salut" },
      [override("greeting", "Coucou", "fr-FR")],
      flatLocale,
      ignoreKey,
    );
    expect(JSON.parse(json)).toEqual({ $schema: schema, greeting: "Coucou", bye: "Salut" });
    expect(effective(JSON.parse(json))).toEqual({ greeting: "Coucou", bye: "Salut" });
  });
});

describe("catalog context files", () => {
  it("never become catalog keys or text after the hosted catalog commands run", async () => {
    const sentinel = "CTX_SENTINEL_e41a";
    const root = await mkdtemp(path.join(os.tmpdir(), "polystella-emdash-context-"));
    const catalogDir = path.join(root, "src", "content", "i18n");
    await mkdir(catalogDir, { recursive: true });
    await writeFile(
      path.join(root, "astro.config.mjs"),
      `export default { i18n: { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] } };\n`,
    );
    await writeFile(
      path.join(root, "polystella.config.mjs"),
      `export default { maxRetries: 0, provider: { kind: "workers-ai", accountId: "a", apiToken: "t", endpoint: "https://example.test/ai", model: "m" } };\n`,
    );
    await writeFile(path.join(catalogDir, "en-US.json"), `{ "nav": { "home": "Home" } }\n`);
    await writeFile(path.join(catalogDir, "pt-BR.json"), `{ "nav": { "home": "" } }\n`);
    await writeFile(path.join(catalogDir, "en-US.context.json"), JSON.stringify({ nav: { home: sentinel }, contextOnly: sentinel }));

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content: string }> };
      const user = body.messages.find((message) => message.role === "user")?.content ?? "";
      const response = [...user.matchAll(/^@@([^@\n]+?)@@$/gm)].map((match) => `@@${match[1]}@@\nInício`).join("\n\n");
      return Response.json({ success: true, result: { response } });
    }) as typeof fetch;
    const deps = { cwd: root, log: () => {}, warn: () => {}, err: () => {} };
    try {
      expect(await runCatalogCommand("sync-ui", [], deps)).toBe(0);
      expect(await runCatalogCommand("translate-ui", [], deps)).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const dictionary = async (locale: string) =>
      JSON.parse(await readFile(path.join(catalogDir, `${locale}.json`), "utf8")) as CatalogSource;
    const options: PolystellaEmdashOptions = {
      provider: { kind: "workers-ai-binding", binding: "AI" },
      catalogs: {
        defaultLocale: "en-US",
        locales: {
          "en-US": { dictionary: await dictionary("en-US"), filePath: "src/content/i18n/en-US.json" },
          "pt-BR": { dictionary: await dictionary("pt-BR"), filePath: "src/content/i18n/pt-BR.json" },
        },
      },
      models: { allowed: ["m"], defaults: "m" },
    };
    expect(() => validatePolystellaEmdashOptions(options)).not.toThrow();
    const flat = flattenEmdashCatalogs(options);
    expect(flat.catalogs.locales["pt-BR"]?.dictionary).toEqual({ "nav.home": "Início" });
    expect(Object.keys(flat.catalogs.locales["en-US"]?.dictionary ?? {})).toEqual(["nav.home"]);
    expect(usableOverrides(flat, "pt-BR", [override("contextOnly", "Valor", "pt-BR")])).toEqual([]);
    expect(JSON.stringify(flat.catalogs)).not.toContain(sentinel);
    expect(serializeCatalog("pt-BR", flat.catalogs.locales["pt-BR"]?.dictionary ?? {}, [])).not.toContain(sentinel);
  });
});
