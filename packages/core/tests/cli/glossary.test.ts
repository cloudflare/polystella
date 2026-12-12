import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it, vi } from "vitest";

import type { CatalogGlossaryConfig } from "../../src/cli/config.js";
import {
  assertSingleGlossarySource,
  glossarySourceLabel,
  hashGlossary,
  loadGlossaries,
  loadGlossariesWithSources,
  validateGlossary,
} from "../../src/cli/glossary.js";

describe("validateGlossary match case and rule conditions", () => {
  it("reads match-case entries and when conditions, and reads matchCase: false as a plain string", () => {
    const glossary = validateGlossary(
      {
        doNotTranslate: [
          "Workers",
          { term: "API", matchCase: true },
          { term: "R2", matchCase: false },
          "Workers",
          { term: "D1", matchCase: true },
          { term: "KV" },
          "KV",
        ],
        preferredTranslations: {
          Edge: { translation: "Bord", matchCase: true },
          cache: { translation: "Cache", matchCase: false },
          blog: { translation: "Blog" },
        },
        styleRules: [
          { category: "numbers", instruction: "Comma decimal.", when: { pattern: "\\d" } },
          { category: "tiers", instruction: "Keep names.", when: { terms: ["Free", "Pro"] } },
        ],
      },
      "test",
    );
    expect(glossary.doNotTranslate).toEqual([{ term: "API", matchCase: true }, { term: "D1", matchCase: true }, "KV", "R2", "Workers"]);
    expect(validateGlossary({ doNotTranslate: [{ term: "API", matchCase: true }, "API"] }, "test").doNotTranslate).toEqual([
      "API",
      { term: "API", matchCase: true },
    ]);
    expect(glossary.preferredTranslations).toEqual({ Edge: { translation: "Bord", matchCase: true }, cache: "Cache", blog: "Blog" });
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
    [{ doNotTranslate: [{ term: "API", matchCase: "yes" }] }, /doNotTranslate\.0\.matchCase: Expected boolean/],
    [{ doNotTranslate: [{ term: "API", matchCase: true, note: "x" }] }, /doNotTranslate\.0\.note: Unrecognized key/],
    [{ preferredTranslations: { Edge: { matchCase: true } } }, /preferredTranslations\.Edge\.translation: Expected non-empty string/],
  ])("rejects an invalid match-case entry: %j", (raw, error) => {
    expect(() => validateGlossary(raw, "test")).toThrow(error);
  });

  it("keeps a plurals flag only where it differs from its list's default, and hashes defaults like plain strings", () => {
    const glossary = validateGlossary(
      {
        doNotTranslate: [
          { term: "Tunnel", plurals: true },
          { term: "R2", plurals: false },
        ],
        preferredTranslations: { Pro: { translation: "Pro", plurals: false }, policy: { translation: "politique", plurals: true } },
      },
      "test",
    );
    expect(glossary.doNotTranslate).toEqual(["R2", { term: "Tunnel", plurals: true }]);
    expect(glossary.preferredTranslations).toEqual({ Pro: { translation: "Pro", plurals: false }, policy: "politique" });
    expect(hashGlossary(validateGlossary({ doNotTranslate: ["R2"], preferredTranslations: { policy: "politique" } }, "test"))).toBe(
      hashGlossary({ ...glossary, doNotTranslate: ["R2"], preferredTranslations: { policy: { translation: "politique", plurals: true } } }),
    );
    expect(hashGlossary(glossary)).not.toBe(hashGlossary({ ...glossary, preferredTranslations: { Pro: "Pro", policy: "politique" } }));
    const plain = validateGlossary({ doNotTranslate: ["R2"], preferredTranslations: { policy: "politique", edge: "bord" } }, "test");
    const explicit = validateGlossary(
      {
        doNotTranslate: [{ term: "R2", plurals: false, matchCase: false }],
        preferredTranslations: { policy: { translation: "politique", plurals: true }, edge: { translation: "bord", matchCase: false } },
      },
      "test",
    );
    expect(explicit).toEqual(plain);
    expect(hashGlossary(explicit)).toBe(hashGlossary(plain));
    expect(() => validateGlossary({ doNotTranslate: [{ term: "API", plurals: "yes" }] }, "test")).toThrow(
      /doNotTranslate\.0\.plurals: Expected boolean/,
    );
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
