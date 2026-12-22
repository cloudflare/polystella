import { afterEach, describe, expect, it, vi } from "vitest";

import { loadGlossaryDefaults, type LoadGlossaryDefaultsOptions } from "../src/config.js";

describe("loadGlossaryDefaults", () => {
  it("loads non-file sources without a project root", async () => {
    const glossaries = await loadGlossaryDefaults({
      locales: ["pt-BR"],
      inline: {
        "pt-BR": {
          preferredTranslations: { edge: "borda" },
        },
      },
    });

    expect(glossaries["pt-BR"]?.preferredTranslations.edge).toBe("borda");
  });

  afterEach(() => vi.unstubAllGlobals());

  it("loads a glossary bundle; terms show as JSON since there is no YAML text", async () => {
    const fetchImpl = vi.fn(async () => Response.json({ site: "blog", release: 1, locales: { "pt-BR": { doNotTranslate: ["Workers"] } } }));
    vi.stubGlobal("fetch", fetchImpl);
    vi.spyOn(console, "info").mockImplementation(() => {});

    const glossaries = await loadGlossaryDefaults({ locales: ["pt-BR"], bundle: { url: "https://example.com/blog.json" } });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(glossaries["pt-BR"]?.doNotTranslate).toEqual(["Workers"]);
    expect(glossaries["pt-BR"]).not.toHaveProperty("source");
  });

  it("keeps a glossary bundle's inflection rules on each locale", async () => {
    const inflectionRules = { en: { words: [["child", "children"]] } };
    vi.stubGlobal("fetch", async () => Response.json({ locales: { "pt-BR": {}, "de-DE": {} }, inflectionRules }));
    vi.spyOn(console, "info").mockImplementation(() => {});

    const glossaries = await loadGlossaryDefaults({ locales: ["pt-BR", "de-DE"], bundle: { url: "https://example.com/blog.json" } });

    expect(glossaries["pt-BR"]?.inflectionRules).toEqual(inflectionRules);
    expect(glossaries["de-DE"]?.inflectionRules).toEqual(inflectionRules);
  });

  it("rejects multiple sources at runtime", async () => {
    const mixed = {
      locales: ["pt-BR"],
      file: "./{locale}.yaml",
      http: { url: "https://example.com/{locale}.yaml" },
      projectRoot: new URL("file:///tmp/"),
    } as unknown as LoadGlossaryDefaultsOptions;

    await expect(loadGlossaryDefaults(mixed)).rejects.toThrow(/exactly one/);
  });
});
