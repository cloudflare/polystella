import { describe, expect, it } from "vitest";

import { resolveCatalogConfig, resolveCatalogOptions, resolveLocaleTagsConfig } from "../../src/cli/config.js";

const i18n = { defaultLocale: "en-US", locales: ["en-US", "pt-BR"] };

describe("resolveCatalogConfig", () => {
  it("keeps Workers AI params and per-locale enable_thinking, and rejects what PolyStella can't send", () => {
    const provider = { kind: "workers-ai", accountId: "a", apiToken: "t", model: "m" };
    const params = { m: { reasoning_effort: "low" } };
    const model = { default: { model: "m", enable_thinking: false }, "pt-BR": { model: "m", enable_thinking: true } };
    expect(resolveCatalogConfig({ provider: { ...provider, model, params } }, i18n).provider).toMatchObject({ model, params });
    expect(() => resolveCatalogConfig({ provider: { ...provider, params: { m: { max_tokens: 1 } } } }, i18n)).toThrow(
      'provider.params.m: cannot set "max_tokens"',
    );
    expect(() => resolveCatalogConfig({ provider: { ...provider, model: { default: { model: "m", thinking: false } } } }, i18n)).toThrow(
      "provider.model.default.thinking: is not recognized",
    );
    expect(() =>
      resolveCatalogConfig({ provider: { kind: "anthropic", apiKey: "k", model: { default: { model: "claude" } } } }, i18n),
    ).toThrow("provider.model.default: must be a non-empty model id string");
  });

  it("reads provider temperature and timeouts, and leaves them out when unset", () => {
    const workers = { kind: "workers-ai", accountId: "a", apiToken: "t", model: "@cf/m" };
    const anthropic = { kind: "anthropic", apiKey: "k", model: "claude-sonnet-4-6" };
    const settings = { temperature: 0.3, timeoutMs: 120_000, firstTokenTimeoutMs: 20_000, idleTimeoutMs: 10_000 };
    for (const provider of [workers, anthropic]) {
      expect(resolveCatalogConfig({ provider: { ...provider, ...settings } }, i18n).provider).toMatchObject(settings);
      const plain = resolveCatalogConfig({ provider }, i18n).provider;
      for (const key of Object.keys(settings)) expect(plain).not.toHaveProperty(key);
    }
  });

  it("rejects a bad temperature or timeout, and a temperature a configured model refuses", () => {
    const workers = { kind: "workers-ai", accountId: "a", apiToken: "t", model: "@cf/m" };
    const anthropic = { kind: "anthropic", apiKey: "k", model: "claude-sonnet-4-6" };
    const resolve = (provider: unknown) => () => resolveCatalogConfig({ provider }, i18n);
    expect(resolve({ ...workers, temperature: -0.1 })).toThrow("provider.temperature: must be a number greater than or equal to 0");
    expect(resolve({ ...anthropic, temperature: 1.1 })).toThrow("provider.temperature: must be a number from 0 to 1");
    expect(resolve({ ...workers, temperature: "hot" })).toThrow("provider.temperature");
    for (const key of ["timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"]) {
      expect(resolve({ ...workers, [key]: 0 })).toThrow(`provider.${key}: must be an integer greater than or equal to 1`);
    }
    expect(resolve({ ...anthropic, model: "claude-opus-4-8", temperature: 0.5 })).toThrow(
      'provider.temperature: model "claude-opus-4-8" does not accept a temperature',
    );
    expect(resolve({ ...anthropic, model: { default: "claude-sonnet-4-6", "pt-BR": "claude-opus-4-8" }, temperature: 0.5 })).toThrow(
      'model "claude-opus-4-8"',
    );
    expect(resolve({ ...anthropic, model: "claude-opus-4-8" })).not.toThrow();
  });

  it("applies catalog defaults and ignores unrelated integration options", () => {
    const resolved = resolveCatalogConfig(
      {
        sourceDir: 42,
        r2: "not relevant to catalog commands",
        provider: {
          kind: "workers-ai",
          accountId: "fake-account",
          apiToken: "fake-token",
          model: { default: "model/default", "pt-BR": "model/pt" },
        },
      },
      i18n,
    );

    expect(resolved).toMatchObject({
      defaultLocale: "en-US",
      locales: ["pt-BR"],
      concurrency: 4,
      maxRetries: 2,
      prompt: {},
      provider: { maxTokens: 8192, batchInputTokenBudget: 4000 },
    });
  });

  it("preserves Anthropic and prompt overrides", () => {
    const resolved = resolveCatalogConfig(
      {
        concurrency: 2,
        maxRetries: 0,
        prompt: { context: "Use product terminology." },
        provider: {
          kind: "anthropic",
          apiKey: "fake-key",
          model: "claude-test",
          maxTokens: 2048,
          batchInputTokenBudget: 1000,
        },
      },
      i18n,
    );

    expect(resolved).toMatchObject({
      concurrency: 2,
      maxRetries: 0,
      prompt: { context: "Use product terminology." },
      provider: { kind: "anthropic", model: "claude-test", maxTokens: 2048, batchInputTokenBudget: 1000 },
    });
  });

  it("validates localeTags against every locale, including the default", () => {
    const tagged = { defaultLocale: "en", locales: ["en", "jp", "es-la"] };
    expect(resolveCatalogConfig({ localeTags: { jp: "ja", "es-la": "es-419" } }, tagged).localeTags).toEqual({
      jp: "ja",
      "es-la": "es-419",
    });
    expect(() => resolveCatalogConfig({}, tagged)).toThrow(/locale "jp" uses tag "jp"/);
    expect(() => resolveCatalogConfig({ localeTags: { jp: "ja", fr: "fr" } }, tagged)).toThrow(/localeTags key "fr"/);
    expect(() => resolveCatalogConfig({ localeTags: { jp: 1 } }, tagged)).toThrow(/localeTags.jp must be a non-empty string/);
  });

  it("reads localeTags without validating credentials", () => {
    const tagged = { defaultLocale: "en", locales: ["en", "jp"] };
    expect(resolveLocaleTagsConfig({ localeTags: { jp: "ja" }, provider: { kind: "workers-ai" } }, tagged)).toEqual({ jp: "ja" });
    expect(resolveLocaleTagsConfig(undefined, i18n)).toBeUndefined();
  });

  it("parses provider.prices for both providers and rejects invalid ones", () => {
    const prices = { "@cf/model": { inputPerMillion: 1, outputPerMillion: 2, cachedInputPerMillion: 0.5 } };
    const workers = { kind: "workers-ai", accountId: "a", apiToken: "t", model: "@cf/model", prices };
    expect(resolveCatalogConfig({ provider: workers }, i18n).provider).toMatchObject({ prices });
    expect(resolveCatalogConfig({ provider: { kind: "anthropic", apiKey: "k", model: "claude", prices } }, i18n).provider).toMatchObject({
      prices,
    });
    expect(resolveCatalogConfig({ provider: { ...workers, prices: undefined } }, i18n).provider).not.toHaveProperty("prices");

    const withPrices = (value: unknown) => () => resolveCatalogConfig({ provider: { ...workers, prices: value } }, i18n);
    expect(withPrices([])).toThrow(/provider\.prices/);
    expect(withPrices({ m: { inputPerMillion: 1 } })).toThrow(/provider\.prices\.m.*outputPerMillion/);
    expect(withPrices({ m: { inputPerMillion: -1, outputPerMillion: 1 } })).toThrow(/provider\.prices\.m.*inputPerMillion/);
    expect(withPrices({ m: { inputPerMillion: 1, outputPerMillion: 1, extra: 1 } })).toThrow(/unknown key "extra"/);
  });

  it("rejects invalid relevant options", () => {
    expect(() => resolveCatalogConfig({ concurrency: 0 }, i18n)).toThrow(/concurrency/);
    expect(() => resolveCatalogConfig({}, { ...i18n, locales: ["en-US", "pt-BR", "pt-BR"] })).toThrow(/duplicates/);
  });

  it("accepts HTTP and R2 glossary sources", () => {
    expect(
      resolveCatalogConfig(
        { glossary: { http: { url: "https://example.com/{locale}.yaml", headers: { Authorization: "Bearer test" } } } },
        i18n,
      ).glossary,
    ).toEqual({ http: { url: "https://example.com/{locale}.yaml", headers: { Authorization: "Bearer test" } } });

    expect(
      resolveCatalogConfig(
        {
          glossary: {
            r2: {
              accountId: "account-id",
              bucket: "glossaries",
              key: "{locale}.yaml",
              accessKeyId: "access-key",
              secretAccessKey: "secret-key",
            },
          },
        },
        i18n,
      ).glossary,
    ).toMatchObject({ r2: { bucket: "glossaries", key: "{locale}.yaml" } });
  });

  it("accepts a glossary bundle with headers and rejects unknown bundle keys", () => {
    const bundle = { url: "https://example.com/blog.json", headers: { "CF-Access-Client-Id": "id" } };
    expect(resolveCatalogConfig({ glossary: { bundle } }, i18n).glossary).toEqual({ bundle });
    const inflectionRules = { es: { suffixes: [["", "s"]] } };
    expect(resolveCatalogConfig({ glossary: { bundle, inflectionRules } }, i18n).glossary).toEqual({ bundle, inflectionRules });
    expect(() => resolveCatalogConfig({ glossary: { bundle: { url: "https://example.com/blog.json", token: "x" } } }, i18n)).toThrow(
      /glossary.bundle/,
    );
    expect(() =>
      resolveCatalogConfig({ glossary: { bundle: { url: "https://example.com/blog.json", headers: { a: "" } } } }, i18n),
    ).toThrow(/glossary.bundle.headers.a/);
    expect(() => resolveCatalogConfig({ glossary: { bundle, http: { url: "https://example.com/{locale}.yaml" } } }, i18n)).toThrow(
      /exactly one/,
    );
  });

  it("requires exactly one glossary source", () => {
    expect(() =>
      resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", http: { url: "https://example.com/{locale}.yaml" } } }, i18n),
    ).toThrow(/exactly one/);
    expect(() => resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", http: undefined } }, i18n)).not.toThrow();
  });

  it("reads glossary.matchInflections next to the source", () => {
    expect(resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", matchInflections: true } }, i18n).glossary).toEqual({
      file: "./{locale}.yaml",
      matchInflections: true,
    });
    expect(() => resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", matchInflections: "yes" } }, i18n)).toThrow(
      /glossary\.matchInflections/,
    );
  });

  it("reads glossary.inflectionRules next to the source", () => {
    const inflectionRules = {
      es: {
        suffixes: [
          ["", "s"],
          ["z", "ces"],
        ],
      },
      en: { words: [["child", "children"]] },
    };
    expect(resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", inflectionRules } }, i18n).glossary).toEqual({
      file: "./{locale}.yaml",
      inflectionRules,
    });
    expect(() => resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", inflectionRules: { "es-MX": {} } } }, i18n)).toThrow(
      /glossary\.inflectionRules: key "es-MX" must be a lowercase language code/,
    );
    expect(() => resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", inflectionRules: { es: [["", "s"]] } } }, i18n)).toThrow(
      /glossary\.inflectionRules: es must be an object with suffixes and\/or words/,
    );
  });

  it("names glossary.inflectionRules when a config still uses glossary.pluralRules", () => {
    expect(() => resolveCatalogConfig({ glossary: { file: "./{locale}.yaml", pluralRules: { es: [["", "s"]] } } }, i18n)).toThrow(
      /glossary\.pluralRules: was renamed to glossary\.inflectionRules/,
    );
  });
});

describe("resolveCatalogOptions", () => {
  it("compiles catalog.ignoreKeys and defaults to none", () => {
    expect(resolveCatalogOptions(undefined)).toEqual({ ignoreKeys: [], messageSyntax: "polystella" });
    expect(resolveCatalogOptions({ provider: "unrelated" })).toEqual({ ignoreKeys: [], messageSyntax: "polystella" });
    const resolved = resolveCatalogOptions({ catalog: { ignoreKeys: ["\\$schema"] } });
    expect(resolved.ignoreKeys).toEqual(["\\$schema"]);
    expect(resolved.ignoreKey?.("$schema")).toBe(true);
  });

  it("rejects invalid catalog blocks at config load", () => {
    expect(() => resolveCatalogOptions({ catalog: { ignoreKeys: ["["] } })).toThrow(
      /configuration error:[\s\S]*catalog\.ignoreKeys: contains an invalid regular expression/,
    );
    expect(() => resolveCatalogOptions({ catalog: { ignoreKeys: [/\$schema/] } })).toThrow(/catalog\.ignoreKeys: must be an array/);
    expect(() => resolveCatalogOptions({ catalog: { ignoreKeys: "\\$schema" } })).toThrow(/catalog\.ignoreKeys: must be an array/);
    expect(() => resolveCatalogOptions({ catalog: { ignoreKey: [] } })).toThrow(/catalog\.ignoreKey: is not recognized/);
    expect(() => resolveCatalogOptions({ catalog: [] })).toThrow(/catalog: must be an object/);
  });

  it("reads catalog.messageSyntax, defaulting to polystella", () => {
    expect(resolveCatalogOptions({ catalog: { messageSyntax: "icu" } }).messageSyntax).toBe("icu");
    expect(resolveCatalogOptions({ catalog: {} }).messageSyntax).toBe("polystella");
    expect(() => resolveCatalogOptions({ catalog: { messageSyntax: "inlang" } })).toThrow(
      /catalog\.messageSyntax: must be "polystella" or "icu"/,
    );
  });

  it("reads catalog.contextFile and leaves it out when unset", () => {
    expect(resolveCatalogOptions({ catalog: { contextFile: "i18n/hints.json" } }).contextFile).toBe("i18n/hints.json");
    expect(resolveCatalogOptions({ catalog: {} })).not.toHaveProperty("contextFile");
    expect(() => resolveCatalogOptions({ catalog: { contextFile: "" } })).toThrow(/catalog\.contextFile: must be a non-empty string/);
    expect(() => resolveCatalogOptions({ catalog: { contextFile: 1 } })).toThrow(/catalog\.contextFile: must be a non-empty string/);
  });
});
