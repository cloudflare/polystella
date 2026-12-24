import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { EMPTY_GLOSSARY, type GlossaryInflectionRules, type PreferredTranslation } from "../../src/glossary.js";

import type { CatalogGlossaryConfig } from "../../src/cli/config.js";
import {
  assertSingleGlossarySource,
  glossarySourceLabel,
  hashGlossary,
  loadGlossaries,
  loadGlossariesWithSources,
  validateGlossary,
} from "../../src/cli/glossary.js";

describe("validateGlossary entry flags and rule conditions", () => {
  it("reads ignore-case entries and when conditions, and reads ignoreCase: false as a plain string", () => {
    const glossary = validateGlossary(
      {
        doNotTranslate: [
          "Workers",
          { term: "API", ignoreCase: true },
          { term: "R2", ignoreCase: false },
          "Workers",
          { term: "D1", ignoreCase: true },
          { term: "KV" },
          "KV",
        ],
        preferredTranslations: {
          Edge: { translation: "Bord", ignoreCase: true },
          cache: { translation: "Cache", ignoreCase: false },
          blog: { translation: "Blog" },
        },
        styleRules: [
          { category: "numbers", instruction: "Comma decimal.", when: { pattern: "\\d" } },
          { category: "tiers", instruction: "Keep names.", when: { terms: ["Free", "Pro"] } },
        ],
      },
      "test",
    );
    expect(glossary.doNotTranslate).toEqual([{ term: "API", ignoreCase: true }, { term: "D1", ignoreCase: true }, "KV", "R2", "Workers"]);
    expect(validateGlossary({ doNotTranslate: [{ term: "API", ignoreCase: true }, "API"] }, "test").doNotTranslate).toEqual([
      "API",
      { term: "API", ignoreCase: true },
    ]);
    expect(glossary.preferredTranslations).toEqual({ Edge: { translation: "Bord", ignoreCase: true }, cache: "Cache", blog: "Blog" });
    expect(glossary.styleRules.map((rule) => rule.when)).toEqual([{ pattern: "\\d" }, { terms: ["Free", "Pro"] }]);
  });

  it.each([
    [{ when: { pattern: "[abc" } }, /styleRules\.0\.when\.pattern: Invalid regular expression/],
    [{ when: { pattern: "\\d", terms: ["x"] } }, /styleRules\.0\.when: Expected an object with either terms or pattern/],
    [{ when: {} }, /styleRules\.0\.when: Expected an object with either terms or pattern/],
    [{ when: { terms: [] } }, /styleRules\.0\.when\.terms: Expected at least one term/],
    [{ when: { terms: ["x"], flags: "i" } }, /styleRules\.0\.when\.flags: Unrecognized key/],
  ])("rejects an invalid when condition: %j", (extra, error) => {
    expect(() => validateGlossary({ styleRules: [{ category: "c", instruction: "i", ...extra }] }, "test")).toThrow(error);
  });

  it.each([
    [{ doNotTranslate: [{ term: "API", ignoreCase: "yes" }] }, /doNotTranslate\.0\.ignoreCase: Expected boolean/],
    [{ doNotTranslate: [{ term: "API", ignoreCase: true, note: "x" }] }, /doNotTranslate\.0\.note: Unrecognized key/],
    [{ preferredTranslations: { Edge: { ignoreCase: true } } }, /preferredTranslations\.Edge\.translation: Expected non-empty string/],
    [{ doNotTranslate: [{ term: "API", inflections: "yes" }] }, /doNotTranslate\.0\.inflections: Expected boolean/],
    [{ preferredTranslations: { Enabled: { translation: [] } } }, /preferredTranslations\.Enabled\.translation: Expected at least one/],
    [
      { preferredTranslations: { Enabled: { translation: ["ativo", ""] } } },
      /preferredTranslations\.Enabled\.translation\.1: Expected non-empty/,
    ],
    [{ preferredTranslations: { Enabled: ["ativo", "ativa"] } }, /preferredTranslations\.Enabled: Expected non-empty string or object/],
  ])("rejects an invalid entry: %j", (raw, error) => {
    expect(() => validateGlossary(raw, "test")).toThrow(error);
  });

  it.each([
    [{ doNotTranslate: [{ term: "API", matchCase: true }] }, /doNotTranslate\.0\.matchCase: Unrecognized key; replaced by ignoreCase/],
    [
      { preferredTranslations: { policy: { translation: "politique", plurals: true } } },
      /policy\.plurals: Unrecognized key; renamed to inflections/,
    ],
  ])("names the new flag when an entry uses an old one: %j", (raw, error) => {
    expect(() => validateGlossary(raw, "test")).toThrow(error);
  });

  it("keeps a flag only where it differs from its default, and hashes defaults like plain strings", () => {
    const glossary = validateGlossary(
      {
        doNotTranslate: [
          { term: "Tunnel", inflections: true },
          { term: "R2", inflections: false },
        ],
        preferredTranslations: { Pro: { translation: "Pro", inflections: false }, policy: { translation: "politique", inflections: true } },
      },
      "test",
    );
    expect(glossary.doNotTranslate).toEqual(["R2", { term: "Tunnel", inflections: true }]);
    expect(glossary.preferredTranslations).toEqual({ Pro: "Pro", policy: { translation: "politique", inflections: true } });
    const plain = validateGlossary({ doNotTranslate: ["R2"], preferredTranslations: { policy: "politique", edge: "bord" } }, "test");
    const explicit = validateGlossary(
      {
        doNotTranslate: [{ term: "R2", inflections: false, ignoreCase: false }],
        preferredTranslations: { policy: { translation: "politique", inflections: false }, edge: { translation: ["bord", "bord"] } },
      },
      "test",
    );
    expect(explicit).toEqual(plain);
    expect(hashGlossary(explicit)).toBe(hashGlossary(plain));
  });

  it("reads warnOnly and keeps it only where it differs from the entry's inflections", () => {
    const glossary = validateGlossary(
      {
        doNotTranslate: [
          { term: "API", warnOnly: false },
          { term: "Tunnel", inflections: true, warnOnly: true },
          { term: "Pages", warnOnly: true },
        ],
        preferredTranslations: { policy: { translation: "politique", inflections: true, warnOnly: false } },
      },
      "test",
    );
    expect(glossary.doNotTranslate).toEqual(["API", { term: "Pages", warnOnly: true }, { term: "Tunnel", inflections: true }]);
    expect(glossary.preferredTranslations).toEqual({ policy: { translation: "politique", inflections: true, warnOnly: false } });
    expect(() => validateGlossary({ doNotTranslate: [{ term: "API", warnOnly: "yes" }] }, "test")).toThrow(/warnOnly/);
  });

  it("reads an array of approved translations, keeping their order and dropping repeats", () => {
    const glossary = validateGlossary(
      {
        preferredTranslations: {
          Enabled: { translation: ["ativado", "ativada", "ativado", "ativo"], ignoreCase: true },
          Off: { translation: ["desligado"] },
        },
      },
      "test",
    );
    expect(glossary.preferredTranslations).toEqual({
      Enabled: { translation: ["ativado", "ativada", "ativo"], ignoreCase: true },
      Off: "desligado",
    });
  });

  it("hashes translation arrays in canonical form without validating them first", () => {
    const hash = (translation: PreferredTranslation) =>
      hashGlossary({ ...EMPTY_GLOSSARY, preferredTranslations: { Enabled: translation } });
    expect(hash({ translation: ["ativo"] })).toBe(hash("ativo"));
    expect(hash({ translation: ["ativo", "ativo"] })).toBe(hash("ativo"));
    expect(hash({ translation: ["ativo", "ativa", "ativo"] })).toBe(hash({ translation: ["ativo", "ativa"] }));
    expect(hash({ translation: ["ativo", "ativa", "ativo", "ativa"] })).toBe(hash({ translation: ["ativo", "ativa"] }));
    expect(hash({ translation: ["ativo", "ativo"], ignoreCase: true })).toBe(hash({ translation: "ativo", ignoreCase: true }));
    expect(hash({ translation: ["ativo", "ativa"], ignoreCase: false, inflections: false })).toBe(
      hash({ translation: ["ativo", "ativa"] }),
    );
    // First occurrence wins the order, and order is part of the hash.
    expect(hash({ translation: ["ativa", "ativo", "ativa"] })).not.toBe(hash({ translation: ["ativo", "ativa"] }));
    expect(hash({ translation: ["ativo", "ativa"] })).not.toBe(hash("ativo"));
    expect(hash({ translation: "ativo", inflections: true })).not.toBe(hash("ativo"));
  });

  it("changes the hash for entries whose flags or renderings change, whatever the key order", () => {
    const base = validateGlossary({ doNotTranslate: ["API"], preferredTranslations: { Enabled: "ativado" } }, "test");
    const hash = hashGlossary(base);
    // A glossary of plain strings hashes exactly as before entry flags existed.
    expect(hash).toBe(
      hashGlossary({ version: "", doNotTranslate: ["API"], preferredTranslations: { Enabled: "ativado" }, styleRules: [], notes: "" }),
    );
    const variants = [
      { doNotTranslate: [{ term: "API", ignoreCase: true }], preferredTranslations: { Enabled: "ativado" } },
      { doNotTranslate: [{ term: "API", inflections: true }], preferredTranslations: { Enabled: "ativado" } },
      { doNotTranslate: ["API"], preferredTranslations: { Enabled: { translation: "ativado", ignoreCase: true } } },
      { doNotTranslate: ["API"], preferredTranslations: { Enabled: { translation: ["ativado", "ativada"] } } },
      { doNotTranslate: ["API"], preferredTranslations: { Enabled: { translation: ["ativada", "ativado"] } } },
    ];
    const hashes = variants.map((raw) => hashGlossary(validateGlossary(raw, "test")));
    expect(new Set([hash, ...hashes]).size).toBe(variants.length + 1);
    const reordered = validateGlossary(
      { preferredTranslations: { Enabled: { inflections: true, ignoreCase: true, translation: "ativado" } }, doNotTranslate: ["API"] },
      "test",
    );
    const ordered = validateGlossary(
      { doNotTranslate: ["API"], preferredTranslations: { Enabled: { translation: "ativado", ignoreCase: true, inflections: true } } },
      "test",
    );
    expect(hashGlossary(reordered)).toBe(hashGlossary(ordered));
    expect(
      hashGlossary({ ...ordered, preferredTranslations: { Enabled: { inflections: true, translation: "ativado", ignoreCase: true } } }),
    ).toBe(hashGlossary(ordered));
  });
});

describe("external glossaries", () => {
  it("loads one HTTP glossary per configured locale", async () => {
    const requested: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requested.push(request.url);
      expect(request.headers.get("authorization")).toBe("Bearer test-token");
      const locale = request.url.includes("pt-BR") ? "pt-BR" : "ja-JP";
      return new Response(`notes: ${locale}\npreferredTranslations:\n  edge: ${locale}-edge`);
    };

    const glossaries = await loadGlossaries({
      config: {
        locales: ["pt-BR", "ja-JP"],
        glossary: {
          http: {
            url: "https://example.com/glossaries/{locale}.yaml",
            headers: { Authorization: "Bearer test-token" },
          },
        },
      },
      fetch: fetchImpl,
    });

    expect(requested.sort()).toEqual(["https://example.com/glossaries/ja-JP.yaml", "https://example.com/glossaries/pt-BR.yaml"]);
    expect(glossaries.get("pt-BR")?.preferredTranslations.edge).toBe("pt-BR-edge");
    expect(glossaries.get("ja-JP")?.notes).toBe("ja-JP");
  });

  it("keeps each fetched glossary's YAML text outside the glossary", async () => {
    const yaml = "# comment\nnotes: kept\n";
    const config = { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } };
    const fetchImpl: typeof fetch = async () => new Response(yaml);

    const loaded = await loadGlossariesWithSources({ config, fetch: fetchImpl });
    const plain = await loadGlossaries({ config, fetch: fetchImpl });

    expect(loaded.get("pt-BR")?.source).toBe(yaml);
    expect(plain.get("pt-BR")).not.toHaveProperty("source");
    expect(loaded.get("pt-BR")?.glossary).toEqual(plain.get("pt-BR"));
  });

  it("keeps file and R2 YAML text exactly, comments and all, and none for inline glossaries", async () => {
    const yaml = "# top comment\r\nversion: v1  # trailing\r\nnotes: kept\r\n";
    const directory = await mkdtemp(path.join(tmpdir(), "polystella-glossary-"));
    try {
      await writeFile(path.join(directory, "pt-BR.yaml"), yaml);
      const config = { locales: ["pt-BR", "ja-JP"], glossary: { file: "./{locale}.yaml" } };
      const projectRoot = pathToFileURL(`${directory}/`);
      const loaded = await loadGlossariesWithSources({ config, projectRoot });
      const plain = await loadGlossaries({ config, projectRoot });
      expect([...loaded.keys()]).toEqual(["pt-BR"]);
      expect(loaded.get("pt-BR")?.source).toBe(yaml);
      expect(loaded.get("pt-BR")?.glossary).toEqual(plain.get("pt-BR"));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    const inline = await loadGlossariesWithSources({
      config: { locales: ["pt-BR"], glossary: { inline: { "pt-BR": { notes: "n" } } } },
    });
    expect(inline.get("pt-BR")).not.toHaveProperty("source");
    expect(inline.get("pt-BR")?.glossary.notes).toBe("n");

    const r2 = await loadGlossariesWithSources({
      config: {
        locales: ["pt-BR"],
        glossary: { r2: { accountId: "a", bucket: "b", key: "{locale}.yaml", accessKeyId: "k", secretAccessKey: "s" } },
      },
      fetch: async () => new Response("# from R2\nnotes: r2\n"),
    });
    expect(r2.get("pt-BR")?.source).toBe("# from R2\nnotes: r2\n");
    expect((await loadGlossariesWithSources({ config: { locales: ["pt-BR"] } })).size).toBe(0);
  });

  it("never prints glossary content as a warning", async () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const loaded = await loadGlossaries({
        config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
        fetch: async () => new Response("notes: !unknown Private text\n"),
      });
      expect(loaded.get("pt-BR")?.notes).toBe("Private text");
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });

  it("still fails on broken glossary YAML, without a warning", async () => {
    const emitWarning = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      await expect(
        loadGlossaries({
          config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
          fetch: async () => new Response("notes: !unknown Private text\nterms: [unclosed\n"),
        }),
      ).rejects.toThrow(/failed to parse glossary YAML/);
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });

  it("retries one transient HTTP failure", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(new Response("notes: recovered"));

    const glossaries = await loadGlossaries({
      config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
      fetch: fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(glossaries.get("pt-BR")?.notes).toBe("recovered");
  });

  it("retries when the HTTP response body fails", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("connection reset"));
          },
        }),
      );
    });
    fetchImpl.mockResolvedValueOnce(new Response("notes: recovered body"));

    const glossaries = await loadGlossaries({
      config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
      fetch: fetchImpl,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(glossaries.get("pt-BR")?.notes).toBe("recovered body");
  });

  it("fails on missing remote files without leaking URL secrets", async () => {
    const promise = loadGlossaries({
      config: {
        locales: ["pt-BR"],
        glossary: { http: { url: "https://example.com/{locale}.yaml?token=do-not-log" } },
      },
      fetch: async () => new Response("missing", { status: 404 }),
    });

    await expect(promise).rejects.toThrow(/HTTP 404/);
    await expect(promise).rejects.not.toThrow(/do-not-log/);
  });

  it("requires HTTPS and a locale placeholder", async () => {
    await expect(
      loadGlossaries({
        config: { locales: ["pt-BR"], glossary: { http: { url: "http://example.com/{locale}.yaml" } } },
        fetch: async () => new Response("notes: unused"),
      }),
    ).rejects.toThrow(/HTTPS/);
    await expect(
      loadGlossaries({
        config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/glossary.yaml" } } },
      }),
    ).rejects.toThrow(/{locale}/);
  });

  it("rejects oversized remote glossaries", async () => {
    await expect(
      loadGlossaries({
        config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
        fetch: async () => new Response("", { headers: { "content-length": "1048577" } }),
      }),
    ).rejects.toThrow(/1048576-byte limit/);
  });

  it("forwards cancellation", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      loadGlossaries({
        config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
        signal: controller.signal,
      }),
    ).rejects.toThrow(/aborted/i);
  });

  it("loads and signs private R2 glossary requests", async () => {
    const requests: Request[] = [];
    const glossaries = await loadGlossaries({
      config: {
        locales: ["pt-BR"],
        glossary: {
          r2: {
            accountId: "account-id",
            bucket: "shared-glossaries",
            key: "locales/{locale}.yaml",
            accessKeyId: "access-key",
            secretAccessKey: "secret-key",
          },
        },
      },
      fetch: async (input, init) => {
        requests.push(new Request(input, init));
        return new Response("notes: from R2");
      },
    });

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toContain("/shared-glossaries/locales/pt-BR.yaml");
    expect(requests[0]?.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
    expect(glossaries.get("pt-BR")?.notes).toBe("from R2");
  });

  it("retries R2 5xx once and does not retry permanent 4xx", async () => {
    const r2 = {
      accountId: "account-id",
      bucket: "shared-glossaries",
      key: "locales/{locale}.yaml",
      accessKeyId: "access-key",
      secretAccessKey: "secret-key",
    } as const;
    const transientFetch = vi.fn<typeof fetch>().mockImplementation(async () => new Response("unavailable", { status: 503 }));
    await expect(loadGlossaries({ config: { locales: ["pt-BR"], glossary: { r2 } }, fetch: transientFetch })).rejects.toThrow(/HTTP 503/);
    expect(transientFetch).toHaveBeenCalledTimes(2);

    const permanentFetch = vi.fn<typeof fetch>().mockResolvedValue(new Response("forbidden", { status: 403 }));
    await expect(loadGlossaries({ config: { locales: ["pt-BR"], glossary: { r2 } }, fetch: permanentFetch })).rejects.toThrow(/HTTP 403/);
    expect(permanentFetch).toHaveBeenCalledTimes(1);
  });

  it("enforces exactly one source at the shared loader boundary", () => {
    const mixed = {
      file: "./{locale}.yaml",
      http: { url: "https://example.com/{locale}.yaml" },
    } as unknown as CatalogGlossaryConfig;
    expect(() => assertSingleGlossarySource(mixed)).toThrow(/exactly one/);
  });

  it("hashes identical glossary content equally across source types", async () => {
    const yaml = "doNotTranslate:\n  - Workers\n  - Cloudflare\nnotes: shared";
    const http = await loadGlossaries({
      config: { locales: ["pt-BR"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
      fetch: async () => new Response(yaml),
    });
    const inline = await loadGlossaries({
      config: {
        locales: ["pt-BR"],
        glossary: { inline: { "pt-BR": { doNotTranslate: ["Workers", "Cloudflare"], notes: "shared" } } },
      },
    });

    expect(hashGlossary(http.get("pt-BR")!)).toBe(hashGlossary(inline.get("pt-BR")!));
  });

  describe("bundle", () => {
    const bundle = {
      site: "blog",
      release: 12,
      generatedAt: "ignored",
      locales: {
        "de-DE": { version: "3", doNotTranslate: ["Workers"], preferredTranslations: { "data center": "Rechenzentrum" } },
        "ja-JP": { version: "7", notes: "ja" },
        "fr-FR": { version: "1" },
      },
    };
    const url = "https://constellation.example.com/glossaries/blog@12.json?token=do-not-log";
    const logger = () => ({ info: vi.fn<(message: string) => void>(), warn: vi.fn<(message: string) => void>() });

    it("fetches once with headers and splits per configured locale", async () => {
      const fetchImpl = vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init);
        expect(request.headers.get("cf-access-client-id")).toBe("id");
        expect(request.headers.get("cf-access-client-secret")).toBe("secret");
        return Response.json(bundle);
      });
      const log = logger();
      const loaded = await loadGlossariesWithSources({
        config: {
          locales: ["de-DE", "ja-JP"],
          glossary: { bundle: { url, headers: { "CF-Access-Client-Id": "id", "CF-Access-Client-Secret": "secret" } } },
        },
        fetch: fetchImpl,
        logger: log,
      });

      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect([...loaded.keys()]).toEqual(["de-DE", "ja-JP"]);
      expect(loaded.get("de-DE")?.glossary.preferredTranslations["data center"]).toBe("Rechenzentrum");
      expect(loaded.get("de-DE")).not.toHaveProperty("source");
      expect(log.info).toHaveBeenCalledWith("glossary bundle blog@12 from https://constellation.example.com/glossaries/blog@12.json");
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("logs the project and content source names of a bundle that has both", async () => {
      const log = logger();
      await loadGlossaries({
        config: { locales: ["de-DE"], glossary: { bundle: { url } } },
        fetch: async () => Response.json({ ...bundle, site: undefined, project: "bookshop", source: "web" }),
        logger: log,
      });
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining("glossary bundle bookshop/web@12 from"));
    });

    it.each([
      ["falls back to site", { site: "blog" }, "blog@12"],
      ["prefers project over site", { site: "blog", project: "bookshop" }, "bookshop@12"],
      ["strips control characters", { project: "boo\u001b[31mk\nshop" }, "boo[31mkshop@12"],
      ["strips control characters from the source", { project: "bookshop", source: "we\u0007b" }, "bookshop/web@12"],
      ["uses <unnamed> with neither", {}, "<unnamed>@12"],
    ])("logs the bundle name: %s", async (_label, names, expected) => {
      const log = logger();
      await loadGlossaries({
        config: { locales: ["de-DE"], glossary: { bundle: { url } } },
        fetch: async () => Response.json({ release: 12, locales: bundle.locales, ...names }),
        logger: log,
      });
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining(`glossary bundle ${expected} from`));
    });

    describe("inflection rules", () => {
      const inflectionRules = {
        en: { suffixes: [["", "s"]], words: [["child", "children"]] },
        pt: { suffixes: [["", "s"]] },
      };
      const load = (hostRules: GlossaryInflectionRules | undefined, log = logger(), withRules = true) =>
        loadGlossariesWithSources({
          config: { locales: ["de-DE", "ja-JP"], glossary: { bundle: { url }, ...(hostRules ? { inflectionRules: hostRules } : {}) } },
          fetch: async () => Response.json(withRules ? { ...bundle, inflectionRules } : bundle),
          logger: log,
        });

      it("puts the bundle's rules on every locale it loads, without touching the glossary", async () => {
        const log = logger();
        const loaded = await load(undefined, log);
        expect(loaded.get("de-DE")?.inflectionRules).toEqual(inflectionRules);
        expect(loaded.get("ja-JP")?.inflectionRules).toEqual(inflectionRules);
        expect(hashGlossary(loaded.get("de-DE")!.glossary)).toBe(
          hashGlossary((await load(undefined, logger(), false)).get("de-DE")!.glossary),
        );
        expect(log.warn).not.toHaveBeenCalled();
      });

      it("lets each host list replace the bundle's, warning once with the language and the lists", async () => {
        const log = logger();
        const loaded = await load(
          { en: { words: [["mouse", "mice"]] }, pt: { suffixes: [], words: [["ir", "vá"]] }, es: { suffixes: [["z", "ces"]] } },
          log,
        );
        expect(loaded.get("de-DE")?.inflectionRules).toEqual({
          en: { suffixes: [["", "s"]], words: [["mouse", "mice"]] },
          pt: { suffixes: [], words: [["ir", "vá"]] },
          es: { suffixes: [["z", "ces"]] },
        });
        expect(log.warn.mock.calls).toEqual([
          [`glossary.inflectionRules replaces the glossary bundle's words for "en"`],
          [`glossary.inflectionRules replaces the glossary bundle's suffixes for "pt"`],
        ]);
      });

      it("doesn't warn when the host sets only lists the bundle leaves unset", async () => {
        const log = logger();
        const loaded = await load({ pt: { words: [["ir", "vá"]] } }, log);
        expect(loaded.get("de-DE")?.inflectionRules?.pt).toEqual({ suffixes: [["", "s"]], words: [["ir", "vá"]] });
        expect(log.warn).not.toHaveBeenCalled();
      });

      it("names both lists when the host replaces both", async () => {
        const log = logger();
        await load({ en: { suffixes: [], words: [] } }, log);
        expect(log.warn.mock.calls).toEqual([[`glossary.inflectionRules replaces the glossary bundle's suffixes and words for "en"`]]);
      });

      it("keeps a bundle language the host doesn't mention, and doesn't warn for a host-only language", async () => {
        const log = logger();
        const loaded = await load({ es: { words: [["niño", "niños"]] } }, log);
        expect(loaded.get("de-DE")?.inflectionRules).toEqual({ ...inflectionRules, es: { words: [["niño", "niños"]] } });
        expect(log.warn).not.toHaveBeenCalled();
      });

      it("doesn't mutate the bundle's or the host's rules, and gives every locale the same merged set", async () => {
        const host = { en: { words: [["mouse", "mice"]] } } satisfies GlossaryInflectionRules;
        const loaded = await load(host);
        expect(loaded.get("de-DE")?.inflectionRules).toBe(loaded.get("ja-JP")?.inflectionRules);
        expect(host).toEqual({ en: { words: [["mouse", "mice"]] } });
        expect(inflectionRules.en.words).toEqual([["child", "children"]]);
      });

      it("treats a bundle with an empty rule set as having rules, so the host's apply on top", async () => {
        const loaded = await loadGlossariesWithSources({
          config: { locales: ["de-DE"], glossary: { bundle: { url }, inflectionRules: { en: { suffixes: [] } } } },
          fetch: async () => Response.json({ ...bundle, inflectionRules: {} }),
          logger: logger(),
        });
        expect(loaded.get("de-DE")?.inflectionRules).toEqual({ en: { suffixes: [] } });
      });

      it("leaves the rules unset without bundle rules, so hosts use their own", async () => {
        const loaded = await load({ en: { words: [["mouse", "mice"]] } }, logger(), false);
        expect(loaded.get("de-DE")).not.toHaveProperty("inflectionRules");
        const inline = await loadGlossariesWithSources({
          config: { locales: ["de-DE"], glossary: { inline: { "de-DE": {} }, inflectionRules: { en: { words: [["mouse", "mice"]] } } } },
        });
        expect(inline.get("de-DE")).not.toHaveProperty("inflectionRules");
      });
    });

    it("hashes a bundle locale like the same YAML glossary", async () => {
      const fromBundle = await loadGlossaries({
        config: { locales: ["de-DE"], glossary: { bundle: { url } } },
        fetch: async () => Response.json(bundle),
        logger: logger(),
      });
      const fromHttp = await loadGlossaries({
        config: { locales: ["de-DE"], glossary: { http: { url: "https://example.com/{locale}.yaml" } } },
        fetch: async () => new Response('version: "3"\ndoNotTranslate: [Workers]\npreferredTranslations:\n  data center: Rechenzentrum\n'),
      });
      expect(hashGlossary(fromBundle.get("de-DE")!)).toBe(hashGlossary(fromHttp.get("de-DE")!));
    });

    it("warns and skips configured locales the bundle lacks", async () => {
      const log = logger();
      const loaded = await loadGlossaries({
        config: { locales: ["de-DE", "es-ES", "pt-BR"], glossary: { bundle: { url } } },
        fetch: async () => Response.json({ locales: bundle.locales }),
        logger: log,
      });
      expect([...loaded.keys()]).toEqual(["de-DE"]);
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining("glossary bundle <unnamed> from"));
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining("has no glossary for es-ES, pt-BR"));
    });

    it("rejects invalid bundles, non-HTTPS URLs and bad headers without leaking the query", async () => {
      const load = (body: string, bundleUrl = url, headers?: Record<string, string>) =>
        loadGlossaries({
          config: { locales: ["de-DE"], glossary: { bundle: { url: bundleUrl, headers } } },
          fetch: async () => new Response(body),
          logger: logger(),
        });
      await expect(load("not json")).rejects.toThrow(/failed to parse glossary bundle JSON/);
      await expect(load("not json")).rejects.not.toThrow(/do-not-log/);
      await expect(load(JSON.stringify({ site: "blog" }))).rejects.toThrow(/locales: Expected object/);
      await expect(load(JSON.stringify({ release: -1, locales: {} }))).rejects.toThrow(/release: Expected non-negative integer/);
      await expect(load(JSON.stringify({ locales: { "de-DE": { nope: 1 } } }))).rejects.toThrow(
        /locale "de-DE"[\s\S]*nope: Unrecognized key/,
      );
      await expect(load("{}", "http://example.com/blog.json")).rejects.toThrow(/glossary.bundle.url must be an HTTPS URL/);
      await expect(load("{}", url, { "bad header": "x" })).rejects.toThrow(/glossary.bundle.headers contains an invalid header/);
    });

    it("fails on redirects such as an Access login page, and retries transient errors once", async () => {
      const redirect = vi.fn<typeof fetch>(
        async () => new Response(null, { status: 302, headers: { location: "https://login.example.com" } }),
      );
      await expect(
        loadGlossaries({ config: { locales: ["de-DE"], glossary: { bundle: { url } } }, fetch: redirect, logger: logger() }),
      ).rejects.toThrow(/HTTP 302/);
      expect(redirect).toHaveBeenCalledTimes(1);

      const flaky = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
        .mockResolvedValueOnce(Response.json(bundle));
      const loaded = await loadGlossaries({
        config: { locales: ["de-DE"], glossary: { bundle: { url } } },
        fetch: flaky,
        logger: logger(),
      });
      expect(flaky).toHaveBeenCalledTimes(2);
      expect(loaded.size).toBe(1);
    });

    it("allows bundles larger than one per-locale file but caps them, and forwards cancellation", async () => {
      const big = vi.fn<typeof fetch>(async () => new Response("", { headers: { "content-length": String(8 * 1024 * 1024 + 1) } }));
      await expect(loadGlossaries({ config: { locales: ["de-DE"], glossary: { bundle: { url } } }, fetch: big })).rejects.toThrow(
        /8388608-byte limit/,
      );
      const controller = new AbortController();
      let requestSignal: AbortSignal | null | undefined;
      const aborting = vi.fn<typeof fetch>(async (_input, init) => {
        requestSignal = init?.signal;
        controller.abort();
        throw new DOMException("aborted", "AbortError");
      });
      await expect(
        loadGlossaries({ config: { locales: ["de-DE"], glossary: { bundle: { url } } }, fetch: aborting, signal: controller.signal }),
      ).rejects.toThrow(/aborted/i);
      expect(aborting).toHaveBeenCalledTimes(1);
      expect(requestSignal?.aborted).toBe(true);
    });

    it("keeps a __proto__ locale as data and rejects a {locale} placeholder", async () => {
      const loaded = await loadGlossaries({
        config: { locales: ["__proto__", "constructor"], glossary: { bundle: { url } } },
        fetch: async () => new Response('{"locales":{"__proto__":{"notes":"odd"}}}'),
        logger: logger(),
      });
      expect(loaded.get("__proto__")?.notes).toBe("odd");
      expect(loaded.has("constructor")).toBe(false);
      await expect(
        loadGlossaries({ config: { locales: ["de-DE"], glossary: { bundle: { url: "https://example.com/{locale}.json" } } } }),
      ).rejects.toThrow(/must not contain "{locale}"/);
    });
  });

  it("redacts HTTP source labels and describes R2 keys", () => {
    expect(glossarySourceLabel({ bundle: { url: "https://user:pass@example.com/blog.json?token=secret" } }, "de-DE")).toBe(
      "https://example.com/blog.json#de-DE",
    );
    expect(glossarySourceLabel({ http: { url: "https://user:pass@example.com/{locale}.yaml?token=secret#part" } }, "pt-BR")).toBe(
      "https://example.com/pt-BR.yaml",
    );
    expect(
      glossarySourceLabel(
        {
          r2: {
            accountId: "account-id",
            bucket: "shared-glossaries",
            key: "locales/{locale}.yaml",
            accessKeyId: "access-key",
            secretAccessKey: "secret-key",
          },
        },
        "pt-BR",
      ),
    ).toBe("r2://shared-glossaries/locales/pt-BR.yaml");
  });
});
