import { describe, expect, it, vi } from "vitest";

import {
  createPlugin,
  polystellaEmdash,
  validatePolystellaEmdashOptions,
  type EmDashCatalogLocale,
  type PolystellaEmdashOptions,
} from "../src/index.js";
import { selectGlossaryForText, type Glossary } from "@cloudflare/polystella-core";
import { codeDefaultThinking, codeFallbackModel, deserializeOptions, localeInflectionRules } from "../src/server/options.js";
import { effectiveModelChoice, type StoredTranslationSettings } from "../src/server/settings-storage.js";

function validOptions(): PolystellaEmdashOptions {
  return {
    provider: { kind: "workers-ai-binding", binding: "AI" },
    catalogs: {
      defaultLocale: "en-US",
      locales: {
        "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" },
        "ja-JP": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/ja-JP.json" },
      },
    },
    models: { allowed: ["model-a", "model-b"], defaults: { default: "model-a", "ja-JP": "model-b" } },
    glossaryDefaults: {
      "ja-JP": {
        version: "1",
        doNotTranslate: ["Cloudflare"],
        preferredTranslations: {},
        styleRules: [],
        notes: "Use concise Japanese.",
      },
    },
    rules: ["Keep product names unchanged."],
  };
}

describe("polystellaEmdash", () => {
  it("keeps descriptor and runtime declarations aligned", () => {
    const options = validOptions();
    const descriptor = polystellaEmdash(options);
    const runtimeOptions = descriptor.options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    const plugin = createPlugin(runtimeOptions);

    expect(descriptor).toMatchObject({
      id: "polystella",
      format: "native",
      entrypoint: "@cloudflare/polystella-emdash",
      adminEntry: "@cloudflare/polystella-emdash/admin",
      adminPages: [
        { path: "/settings", label: "Settings", icon: "gear", group: "PolyStella" },
        { path: "/catalog", label: "Catalog", icon: "book-open-text", group: "PolyStella" },
        { path: "/batch-translation", label: "Batch translation", icon: "translate", group: "PolyStella" },
      ],
      capabilities: ["content:read", "content:revisions:read", "schema:read"],
      storage: {
        catalog_overrides: { indexes: ["locale"] },
        batch_jobs: { indexes: ["createdAt"] },
        batch_results: { indexes: ["jobId", "outcome"] },
        ai_translations: { indexes: ["locale"] },
        ai_translation_pending: { indexes: [] },
      },
    });
    expect(plugin.id).toBe(descriptor.id);
    expect(plugin.version).toBe(descriptor.version);
    expect(plugin.storage).toEqual(descriptor.storage);
    expect(Object.keys(plugin.routes)).toEqual([
      "settings/collections",
      "settings/translation",
      "policy",
      "models/reasoning",
      "ai-translation",
      "ai-translation/pending",
      "ai-translation/status",
      "ai-translation/review",
      "translate-content",
      "translate-content/check",
      "catalog",
      "catalog/generate",
      "catalog/overrides",
      "catalog/clear-synced",
      "catalog/runtime",
      "catalog/export",
      "translation-sandbox",
      "batch/jobs",
      "batch/start",
      "batch/check",
      "batch/cancel",
      "batch/retry",
      "batch/delete",
      "batch/list",
      "batch/translate",
      "batch/record",
      "batch/results",
      "batch/entries",
      "overrides",
      "translate-entry",
      "agent/batch-start",
      "agent/batch-retry",
      "agent/catalog-status",
      "agent/translate-text",
      "agent/translate-entry",
      "openapi",
    ]);
    expect(Object.keys(plugin.mcp?.tools ?? {})).toEqual([
      "batch_jobs",
      "batch_results",
      "batch_check",
      "batch_start",
      "batch_start_publish_or_update",
      "batch_cancel",
      "batch_retry",
      "catalog_status",
      "catalog_export",
      "collection_policy",
      "translate_text",
      "translate_entry",
    ]);
    expect(plugin.admin.entry).toBe(descriptor.adminEntry);
    expect(plugin.admin.pages).toEqual(descriptor.adminPages);
    expect(descriptor).not.toHaveProperty("settingsSchema");
    expect(plugin.admin).not.toHaveProperty("settingsSchema");
  });

  it("preserves arbitrary dictionary keys through EmDash's generated module", () => {
    const options = validOptions();
    options.catalogs.locales["en-US"] = {
      dictionary: JSON.parse('{"__proto__":"Safe"}') as Record<string, string>,
      filePath: "src/i18n/en-US.json",
    };
    const runtimeOptions = polystellaEmdash(options).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");

    const generatedOptions = Function(`"use strict"; return (${JSON.stringify(runtimeOptions)});`)() as {
      serialized: string;
    };
    const decoded = JSON.parse(generatedOptions.serialized) as PolystellaEmdashOptions;

    expect(Object.hasOwn(decoded.catalogs.locales["en-US"]?.dictionary ?? {}, "__proto__")).toBe(true);
    expect(() => createPlugin(generatedOptions)).not.toThrow();
  });

  it("accepts and preserves nested catalog dictionaries", () => {
    const options = validOptions();
    options.catalogs.locales["en-US"] = {
      dictionary: { nav: { i18n_group_title: "Navigation", home: "Home" } },
      filePath: "src/i18n/en-US.json",
    };
    const runtimeOptions = polystellaEmdash(options).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");

    const decoded = JSON.parse(runtimeOptions.serialized) as PolystellaEmdashOptions;
    expect(decoded.catalogs.locales["en-US"]?.dictionary).toEqual({
      nav: { i18n_group_title: "Navigation", home: "Home" },
    });
    expect(() => createPlugin(runtimeOptions)).not.toThrow();
  });

  it("accepts catalog locales up to 64 characters and rejects longer or malformed tags", () => {
    const withLocale = (locale: string) => ({
      ...validOptions(),
      catalogs: { defaultLocale: locale, locales: { [locale]: { dictionary: {}, filePath: "src/i18n/x.json" } } },
      localeTags: { [locale]: "fr" },
      models: { allowed: ["model-a"], defaults: "model-a" },
      glossaryDefaults: undefined,
    });
    expect(() => validatePolystellaEmdashOptions(withLocale(`fr${"-abcdefg".repeat(7)}-abcde`))).not.toThrow();
    for (const bad of [`fr${"-abcdefg".repeat(7)}-abcdef`, "e", "en_US", "en-"]) {
      expect(() => validatePolystellaEmdashOptions(withLocale(bad))).toThrow("must be a valid EmDash locale");
    }
  });

  it.each([
    ["binding", { ...validOptions(), provider: { kind: "workers-ai-binding", binding: "not-valid!" } }],
    ["batch queue binding", { ...validOptions(), batchQueueBinding: "not-valid!" }],
    ["removed collections option", { ...validOptions(), collections: {} }],
    [
      "reserved UI model",
      { ...validOptions(), models: { allowed: ["__polystella_code_default__"], defaults: "__polystella_code_default__" } },
    ],
    ["default model", { ...validOptions(), models: { allowed: ["model-a"], defaults: "model-b" } }],
    ["model locale", { ...validOptions(), models: { allowed: ["model-a"], defaults: { default: "model-a", "fr-FR": "model-a" } } }],
    ["glossary locale", { ...validOptions(), glossaryDefaults: { "fr-FR": validOptions().glossaryDefaults?.["ja-JP"] } }],
    ["default locale", { ...validOptions(), catalogs: { defaultLocale: "fr-FR", locales: validOptions().catalogs.locales } }],
    [
      "repository path",
      {
        ...validOptions(),
        catalogs: {
          defaultLocale: "en-US",
          locales: { "en-US": { dictionary: {}, filePath: "../en-US.json" } },
        },
      },
    ],
    [
      "dictionary value",
      {
        ...validOptions(),
        catalogs: {
          defaultLocale: "en-US",
          locales: { "en-US": { dictionary: { greeting: 1 }, filePath: "src/i18n/en-US.json" } },
        },
      },
    ],
  ])("rejects invalid %s configuration", (_name, options) => {
    expect(() => validatePolystellaEmdashOptions(options)).toThrow("[polystella-emdash]");
  });

  describe("glossary rule conditions and entry flags", () => {
    const withGlossary = (glossary: Record<string, unknown>) => ({
      ...validOptions(),
      glossaryDefaults: {
        "ja-JP": { version: "1", doNotTranslate: [], preferredTranslations: {}, styleRules: [], notes: "", ...glossary },
      },
    });
    const withRule = (when: unknown) => withGlossary({ styleRules: [{ category: "tone", instruction: "Formal.", when }] });

    it("accepts when conditions, entry flags and translation arrays, and keeps them through serialization", () => {
      const glossaryDefaults = withGlossary({
        doNotTranslate: [
          "Cloudflare",
          { term: "R2", ignoreCase: true },
          { term: "D1", ignoreCase: false },
          { term: "KV", inflections: true, warnOnly: false },
          { term: "Pages", warnOnly: true },
        ],
        preferredTranslations: {
          edge: "bord",
          Pro: { translation: "Pro", ignoreCase: true, inflections: false },
          cache: { translation: "cache" },
          Enabled: { translation: ["ativado", "ativada"], inflections: true },
        },
        styleRules: [
          { category: "a", instruction: "A.", when: { terms: ["Pro", "Free"] } },
          { category: "b", instruction: "B.", when: { pattern: "\\d+" } },
        ],
      }).glossaryDefaults;
      const options = { ...validOptions(), glossaryDefaults } as PolystellaEmdashOptions;
      expect(() => validatePolystellaEmdashOptions(options)).not.toThrow();
      const runtimeOptions = polystellaEmdash(options).options;
      if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
      expect(deserializeOptions(runtimeOptions).glossaryDefaults?.["ja-JP"]).toMatchObject(glossaryDefaults["ja-JP"] ?? {});
    });

    it.each([
      ["an invalid pattern", withRule({ pattern: "(" }), "is not a valid regular expression"],
      ["an empty pattern", withRule({ pattern: "" }), "pattern must be a non-empty string"],
      ["both terms and pattern", withRule({ terms: ["a"], pattern: "a" }), "exactly one of terms or pattern"],
      ["neither terms nor pattern", withRule({}), "exactly one of terms or pattern"],
      ["empty terms", withRule({ terms: [] }), "terms must be a non-empty string array"],
      ["an unknown condition key", withRule({ terms: ["a"], flags: "i" }), "flags"],
      ["ignoreCase as a string", withGlossary({ doNotTranslate: [{ term: "R2", ignoreCase: "true" }] }), "ignoreCase must be a boolean"],
      [
        "ignoreCase as a number on a translation",
        withGlossary({ preferredTranslations: { edge: { translation: "bord", ignoreCase: 1 } } }),
        "ignoreCase must be a boolean",
      ],
      ["inflections as a string", withGlossary({ doNotTranslate: [{ term: "R2", inflections: "true" }] }), "inflections must be a boolean"],
      ["warnOnly as a string", withGlossary({ doNotTranslate: [{ term: "R2", warnOnly: "true" }] }), "warnOnly must be a boolean"],
      [
        "an empty translation array",
        withGlossary({ preferredTranslations: { edge: { translation: [] } } }),
        "preferredTranslations.edge.translation must list at least one translation",
      ],
      [
        "an empty string in a translation array",
        withGlossary({ preferredTranslations: { edge: { translation: ["bord", ""] } } }),
        "preferredTranslations.edge.translation[1] must be a non-empty trimmed string",
      ],
      [
        "the old matchCase flag",
        withGlossary({ doNotTranslate: [{ term: "R2", matchCase: true }] }),
        "doNotTranslate[0].matchCase was replaced by ignoreCase",
      ],
      [
        "the old plurals flag",
        withGlossary({ preferredTranslations: { edge: { translation: "bord", plurals: true } } }),
        "preferredTranslations.edge.plurals was renamed to inflections",
      ],
      ["an unknown term key", withGlossary({ doNotTranslate: [{ term: "R2", note: "x" }] }), "note"],
    ])("rejects %s", (_name, options, message) => {
      expect(() => validatePolystellaEmdashOptions(options)).toThrow(message);
    });
  });

  it("validates model params and timeouts, and keeps them and the glossary match options through serialization", () => {
    const base = validOptions();
    const params = { "model-a": { enable_thinking: false } };
    const glossaryInflectionRules = {
      es: {
        suffixes: [
          ["", "s"],
          ["z", "ces"],
        ],
      },
      en: { words: [["child", "children"]] },
    } as const;
    const options: PolystellaEmdashOptions = {
      ...base,
      provider: { kind: "workers-ai-binding", binding: "AI", timeoutMs: 120_000 },
      models: { ...base.models, params },
      glossaryMatchInflections: true,
      glossaryInflectionRules,
    };
    const runtimeOptions = polystellaEmdash(options).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(runtimeOptions)).toMatchObject({
      provider: { timeoutMs: 120_000 },
      models: { params },
      glossaryMatchInflections: true,
      glossaryInflectionRules,
    });
    expect(() => validatePolystellaEmdashOptions({ ...options, glossaryInflectionRules: { es: { suffixes: [["z"]] } } })).toThrow(
      "options.glossaryInflectionRules: es.suffixes[0] must be [ending, replacement]",
    );
    expect(() => validatePolystellaEmdashOptions({ ...options, glossaryInflectionRules: { es: [["", "s"]] } })).toThrow(
      "options.glossaryInflectionRules: es must be an object with suffixes and/or words",
    );
    const fromBundle = { en: { suffixes: [["", "s"]], words: [["mouse", "mice"]] } } as const;
    const glossaryDefaults = {
      "ja-JP": { version: "1", doNotTranslate: [], preferredTranslations: {}, styleRules: [], notes: "", inflectionRules: fromBundle },
    };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const withBundle = polystellaEmdash({ ...options, glossaryDefaults }).options;
      if (withBundle === undefined) throw new Error("descriptor options are missing");
      expect(deserializeOptions(withBundle).glossaryDefaults?.["ja-JP"]?.inflectionRules).toEqual(fromBundle);
      expect(warn.mock.calls).toEqual([[`[polystella-emdash] glossaryInflectionRules replaces the glossary bundle's words for "en"`]]);
    } finally {
      warn.mockRestore();
    }
    expect(() =>
      validatePolystellaEmdashOptions({
        ...options,
        glossaryDefaults: { "ja-JP": { ...glossaryDefaults["ja-JP"], inflectionRules: { en: { words: [["mouse"]] } } } },
      }),
    ).toThrow("options.glossaryDefaults.ja-JP.inflectionRules: en.words[0]");
    expect(() => validatePolystellaEmdashOptions({ ...options, glossaryPluralRules: { es: [["", "s"]] } })).toThrow(
      "options.glossaryPluralRules was renamed to glossaryInflectionRules",
    );

    expect(() => validatePolystellaEmdashOptions({ ...options, models: { ...base.models, params: { "model-c": {} } } })).toThrow(
      "options.models.params.model-c must exist in options.models.allowed",
    );
    expect(() =>
      validatePolystellaEmdashOptions({ ...options, models: { ...base.models, params: { "model-a": { messages: [] } } } }),
    ).toThrow('options.models.params.model-a cannot set "messages"; PolyStella sets it');
    expect(() =>
      validatePolystellaEmdashOptions({ ...options, models: { ...base.models, params: { "model-a": { enable_thinking: "off" } } } }),
    ).toThrow("options.models.params.model-a enable_thinking must be true or false");

    const defaults = { default: { model: "model-a", enable_thinking: false }, "ja-JP": { model: "model-a", enable_thinking: true } };
    const withThinking = polystellaEmdash({ ...options, models: { ...base.models, defaults } }).options;
    if (withThinking === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(withThinking).models.defaults).toEqual(defaults);
    expect(() =>
      validatePolystellaEmdashOptions({
        ...options,
        models: { ...base.models, defaults: { default: { model: "model-a", enable_thinking: "on" } } },
      }),
    ).toThrow("options.models.defaults.default.enable_thinking must be true or false");
    expect(() =>
      validatePolystellaEmdashOptions({
        ...options,
        models: { ...base.models, defaults: { default: { model: "model-a", reasoning: true } } },
      }),
    ).toThrow("options.models.defaults.default.reasoning");
    expect(() =>
      validatePolystellaEmdashOptions({
        ...options,
        models: { ...base.models, defaults, params: { "model-a": { chat_template_kwargs: { enable_thinking: true } } } },
      }),
    ).toThrow("options.models.defaults.default sets enable_thinking twice");
    expect(() =>
      validatePolystellaEmdashOptions({ ...options, provider: { kind: "workers-ai-binding", binding: "AI", timeoutMs: 0 } }),
    ).toThrow("options.provider.timeoutMs must be a positive integer");
  });

  it("keeps the streamed-reply settings, and rejects invalid ones", () => {
    const streaming = { stream: false, firstTokenTimeoutMs: 90_000, idleTimeoutMs: 45_000 };
    for (const provider of [
      { kind: "workers-ai-binding", binding: "AI", ...streaming },
      { kind: "workers-ai-http", accountIdEnv: "CF_ACCOUNT_ID", apiTokenEnv: "CF_API_TOKEN", ...streaming },
    ] as const) {
      const runtimeOptions = polystellaEmdash({ ...validOptions(), provider }).options;
      if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
      expect(deserializeOptions(runtimeOptions).provider).toEqual(provider);
    }
    const binding = { kind: "workers-ai-binding", binding: "AI" } as const;
    expect(() => validatePolystellaEmdashOptions({ ...validOptions(), provider: { ...binding, stream: "no" as never } })).toThrow(
      "options.provider.stream must be true or false",
    );
    expect(() => validatePolystellaEmdashOptions({ ...validOptions(), provider: { ...binding, idleTimeoutMs: -1 } })).toThrow(
      "options.provider.idleTimeoutMs must be a positive integer",
    );
  });

  it("keeps provider temperature and limits through serialization, and rejects invalid ones", () => {
    const binding = { kind: "workers-ai-binding", binding: "AI" } as const;
    const provider = {
      ...binding,
      temperature: 0.3,
      maxTokens: 8192,
      timeoutMs: 100_000,
      limits: { maxTokens: 16_000, temperature: 1, timeoutMs: 300_000, firstTokenTimeoutMs: 120_000, idleTimeoutMs: 60_000 },
    };
    for (const kind of [
      provider,
      { ...provider, kind: "workers-ai-http", accountIdEnv: "A", apiTokenEnv: "T", binding: undefined },
    ] as const) {
      const clean = JSON.parse(JSON.stringify(kind));
      const runtimeOptions = polystellaEmdash({ ...validOptions(), provider: clean }).options;
      if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
      expect(deserializeOptions(runtimeOptions).provider).toEqual(clean);
    }

    const invalid = (extra: Record<string, unknown>) => () =>
      validatePolystellaEmdashOptions({ ...validOptions(), provider: { ...binding, ...extra } });
    expect(invalid({ temperature: -1 })).toThrow("options.provider.temperature must be a number from 0 to 2");
    expect(invalid({ temperature: 2.5 })).toThrow("options.provider.temperature must be a number from 0 to 2");
    expect(invalid({ limits: { maxTokens: 100 } })).toThrow("options.provider.limits.maxTokens must be an integer from 256 to 131072");
    expect(invalid({ limits: { timeoutMs: 500 } })).toThrow("options.provider.limits.timeoutMs must be an integer from 1000 to 600000");
    expect(invalid({ limits: { temperature: 3 } })).toThrow("options.provider.limits.temperature must be a number from 0 to 2");
    expect(invalid({ limits: { stream: true } })).toThrow("options.provider.limits.stream is not supported");
    expect(invalid({ limits: "high" })).toThrow("options.provider.limits must be an object");
    expect(invalid({ maxTokens: 9000, limits: { maxTokens: 8192 } })).toThrow(
      "options.provider.maxTokens cannot be above options.provider.limits.maxTokens (8192)",
    );
    expect(invalid({ timeoutMs: 400_000, limits: { timeoutMs: 300_000 } })).toThrow("options.provider.timeoutMs cannot be above");
    expect(invalid({ temperature: 1.5, limits: { temperature: 1 } })).toThrow("options.provider.temperature cannot be above");
    // `provider` values are deployment-owned: PolyStella's ceilings bound administrators and runs, not these.
    expect(invalid({ timeoutMs: 900_000, maxTokens: 200_000, firstTokenTimeoutMs: 900_000 })).not.toThrow();
    expect(invalid({ temperature: 0.5, limits: { timeoutMs: 300_000 } })).not.toThrow();
    // A limit below PolyStella's built-in default needs a `provider` value within it.
    expect(invalid({ limits: { timeoutMs: 100_000 } })).toThrow(
      "options.provider.limits.timeoutMs (100000) is below PolyStella's default of 200000",
    );
    expect(invalid({ timeoutMs: 100_000, limits: { timeoutMs: 100_000 } })).not.toThrow();
    expect(invalid({ limits: { maxTokens: 4096 } })).toThrow(
      "options.provider.limits.maxTokens (4096) is below PolyStella's default of 8192",
    );
    expect(invalid({ limits: { idleTimeoutMs: 10_000 } })).toThrow("options.provider.limits.idleTimeoutMs");
  });

  it("refuses a provider temperature while an allowed model rejects it", () => {
    const options = { ...validOptions(), provider: { kind: "workers-ai-binding", binding: "AI", temperature: 0.5 } as const };
    const allowed =
      (...models: string[]) =>
      () =>
        validatePolystellaEmdashOptions({ ...options, models: { allowed: models, defaults: models[0] } });
    expect(allowed("@cf/meta/llama-3.1-8b-instruct")).not.toThrow();
    expect(allowed("@cf/meta/llama-3.1-8b-instruct", "claude-opus-4-8")).toThrow(
      'options.provider.temperature: model "claude-opus-4-8" in options.models.allowed does not accept a temperature',
    );
  });

  describe("models.prices", () => {
    const withModels = (extra: Record<string, unknown>) => ({
      ...validOptions(),
      models: { allowed: ["model-a", "model-b"], defaults: "model-a", ...extra },
    });

    it("accepts and serializes prices, with or without a cached rate", () => {
      const models = {
        prices: {
          "model-a": { inputPerMillion: 0.1, outputPerMillion: 0.5, cachedInputPerMillion: 0.02 },
          "model-b": { inputPerMillion: 0, outputPerMillion: 0 },
        },
      };
      const runtimeOptions = polystellaEmdash(withModels(models)).options;
      if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
      expect(deserializeOptions(runtimeOptions).models).toMatchObject(models);
    });

    it.each<[string, unknown, string]>([
      [
        "a model that is not allowed",
        { "model-z": { inputPerMillion: 1, outputPerMillion: 1 } },
        "options.models.prices.model-z must exist in options.models.allowed",
      ],
      [
        "a missing output rate",
        { "model-a": { inputPerMillion: 1 } },
        "options.models.prices.model-a outputPerMillion must be a number of USD, 0 or more",
      ],
      [
        "a negative rate",
        { "model-a": { inputPerMillion: -1, outputPerMillion: 1 } },
        "options.models.prices.model-a inputPerMillion must be",
      ],
      [
        "an unknown key",
        { "model-a": { inputPerMillion: 1, outputPerMillion: 1, extra: 1 } },
        'options.models.prices.model-a has unknown key "extra"',
      ],
      ["a non-object price", { "model-a": 5 }, "options.models.prices.model-a must be an object"],
      ["a non-object map", [], "options.models.prices"],
    ])("rejects %s", (_name, prices, message) => {
      expect(() => validatePolystellaEmdashOptions(withModels({ prices }))).toThrow(message);
    });
  });

  describe("thinking options", () => {
    const withModels = (extra: Record<string, unknown>) => ({
      ...validOptions(),
      models: { allowed: ["model-a", "model-b"], defaults: "model-a", ...extra },
    });

    it("accepts and serializes reasoningInput", () => {
      const models = { reasoningInput: { "model-a": { off: { enable_thinking: false } } } };
      const runtimeOptions = polystellaEmdash(withModels(models)).options;
      if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
      expect(deserializeOptions(runtimeOptions).models).toMatchObject(models);
    });

    it.each<[string, Record<string, unknown>]>([
      ["a model that is not allowed", { reasoningInput: { "model-z": { off: {} } } }],
      ["an invalid effort key", { reasoningInput: { "model-a": { "Off!": {} } } }],
      ["a non-object input", { reasoningInput: { "model-a": { off: "x" } } }],
      ["a non-boolean enable_thinking", { reasoningInput: { "model-a": { off: { enable_thinking: "no" } } } }],
      ...["messages", "max_tokens", "prompt", "stream"].map((key): [string, Record<string, unknown>] => [
        `a reserved ${key} field`,
        { reasoningInput: { "model-a": { off: { [key]: 1 } } } },
      ]),
    ])("rejects %s", (_name, models) => {
      expect(() => validatePolystellaEmdashOptions(withModels(models))).toThrow("[polystella-emdash]");
    });

    it("shows the code-default thinking from models.defaults and models.params", () => {
      const options = (models: Record<string, unknown>) => withModels(models) as PolystellaEmdashOptions;
      expect(codeDefaultThinking(options({}), "ja-JP")).toBeNull();
      expect(codeDefaultThinking(options({ params: { "model-a": { reasoning_effort: "low" } } }), "ja-JP")).toBe("low");
      expect(codeDefaultThinking(options({ params: { "model-a": { enable_thinking: false } } }), "ja-JP")).toBe("none");
      expect(codeDefaultThinking(options({ params: { "model-a": { chat_template_kwargs: { enable_thinking: true } } } }), "ja-JP")).toBe(
        "on",
      );
      const perLocale = options({ defaults: { default: "model-a", "ja-JP": { model: "model-a", enable_thinking: false } } });
      expect(codeDefaultThinking(perLocale, "ja-JP")).toBe("none");
      expect(codeDefaultThinking(perLocale, "fr-FR")).toBeNull();
    });

    it("shows DeepSeek's thinking default as it is sent, and other models' params as written", () => {
      const deepseek = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
      const gptOss = "@cf/openai/gpt-oss-120b";
      const options = (defaults: string, params?: Record<string, unknown>) =>
        ({
          ...validOptions(),
          models: { allowed: [deepseek, gptOss], defaults, ...(params === undefined ? {} : { params }) },
        }) as PolystellaEmdashOptions;
      expect(codeDefaultThinking(options(deepseek), "ja-JP")).toBe("none");
      expect(codeDefaultThinking(options(deepseek, { [deepseek]: { enable_thinking: true } }), "ja-JP")).toBe("on");
      expect(codeDefaultThinking(options(gptOss, { [gptOss]: { reasoning_effort: "low" } }), "ja-JP")).toBe("low");
      expect(codeDefaultThinking(options(gptOss), "ja-JP")).toBeNull();
    });
  });

  it("makes models.defaults optional: the first allowed model is the code fallback", () => {
    const withoutDefaults: PolystellaEmdashOptions = { ...validOptions(), models: { allowed: ["model-b", "model-a"] } };
    expect(() => validatePolystellaEmdashOptions(withoutDefaults)).not.toThrow();
    const runtimeOptions = polystellaEmdash(withoutDefaults).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    const restored = deserializeOptions(runtimeOptions);
    expect(restored.models).not.toHaveProperty("defaults");
    expect(codeFallbackModel(restored, "ja-JP")).toBe("model-b");
    expect(
      codeDefaultThinking({ ...restored, models: { ...restored.models, params: { "model-b": { reasoning_effort: "low" } } } }, "ja-JP"),
    ).toBe("low");
    expect(codeFallbackModel(validOptions(), "ja-JP")).toBe("model-b");
    expect(codeFallbackModel(validOptions(), "fr-FR")).toBe("model-a");
  });

  describe("effectiveModelChoice", () => {
    const stored = (
      global: { model: string | null; reasoning: string | null },
      locale: { model: string | null; reasoning: string | null },
    ) =>
      ({
        ...global,
        locales: { "ja-JP": { ...locale, glossaryMode: "default", glossaryText: "" } },
      }) as unknown as StoredTranslationSettings;
    const none = { model: null, reasoning: null };

    it("prefers the locale's model and effort, then the global ones, then the code fallback", () => {
      const configured = validOptions();
      expect(
        effectiveModelChoice(configured, stored({ model: "model-a", reasoning: "high" }, { model: "model-b", reasoning: "low" }), "ja-JP"),
      ).toEqual({
        model: "model-b",
        reasoning: "low",
      });
      expect(effectiveModelChoice(configured, stored({ model: "model-a", reasoning: "high" }, none), "ja-JP")).toEqual({
        model: "model-a",
        reasoning: "high",
      });
      expect(effectiveModelChoice(configured, stored(none, none), "ja-JP")).toEqual({ model: "model-b", reasoning: null });
    });
  });

  it("keeps the batch queue binding through serialization", () => {
    const runtimeOptions = polystellaEmdash({ ...validOptions(), batchQueueBinding: "POLYSTELLA_BATCH" }).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(runtimeOptions).batchQueueBinding).toBe("POLYSTELLA_BATCH");
  });

  it("supports runtime HTTP credential names without serializing credential values", () => {
    const configured: PolystellaEmdashOptions = {
      ...validOptions(),
      provider: {
        kind: "workers-ai-http",
        accountIdEnv: "CLOUDFLARE_ACCOUNT_ID",
        apiTokenEnv: "CLOUDFLARE_WORKERS_AI_TOKEN",
      },
    };
    const descriptor = polystellaEmdash(configured);
    const serialized = descriptor.options?.serialized ?? "";

    expect(serialized).toContain("CLOUDFLARE_WORKERS_AI_TOKEN");
    expect(serialized).not.toContain("fake-token");
    expect(JSON.stringify(descriptor)).not.toContain('apiToken":"secret');
  });

  it("validates blockFields and round-trips them through serialized runtime options", () => {
    const configured = validOptions();
    const blockFields = { "marketing.hero": ["headline", "banners[].title", "cta.label"] };
    expect(() => validatePolystellaEmdashOptions({ ...configured, blockFields })).not.toThrow();
    expect(() => validatePolystellaEmdashOptions({ ...configured, blockFields: { block: ["children"] } })).toThrow("reserved");
    expect(() => validatePolystellaEmdashOptions({ ...configured, blockFields: { "marketing.hero": ["a..b"] } })).toThrow(
      "options.blockFields.marketing.hero[0]",
    );
    expect(() => validatePolystellaEmdashOptions({ ...configured, blockFields: { image: [] } })).not.toThrow();
    expect(() =>
      validatePolystellaEmdashOptions({ ...configured, blockFields: { faq: ["question", { path: "answer", format: "markdown" }] } }),
    ).not.toThrow();
    expect(() => validatePolystellaEmdashOptions({ ...configured, glossaryMatchInflections: true })).not.toThrow();
    expect(() => validatePolystellaEmdashOptions({ ...configured, glossaryMatchInflections: "yes" })).toThrow(
      "options.glossaryMatchInflections must be a boolean",
    );
    expect(() => validatePolystellaEmdashOptions({ ...configured, blockFields: { faq: [{ path: "answer", format: "html" }] } })).toThrow(
      'options.blockFields.faq[0].format must be "markdown"',
    );
    expect(() =>
      validatePolystellaEmdashOptions({ ...configured, blockFields: { faq: ["answer", { path: "answer", format: "markdown" }] } }),
    ).toThrow("duplicates");
    expect(() => validatePolystellaEmdashOptions({ ...configured, blockFields: { "marketing.hero": ["title", "title"] } })).toThrow(
      "options.blockFields.marketing.hero cannot contain duplicates",
    );

    const descriptor = polystellaEmdash({ ...configured, blockFields });
    const runtimeOptions = descriptor.options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(runtimeOptions).blockFields).toEqual(blockFields);
  });

  it("validates localeTags and round-trips them through serialized runtime options", () => {
    const configured: PolystellaEmdashOptions = {
      ...validOptions(),
      catalogs: {
        defaultLocale: "en-US",
        locales: {
          "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" },
          jp: { dictionary: { greeting: "Hello" }, filePath: "src/i18n/jp.json" },
        },
      },
      models: { allowed: ["model-a"], defaults: "model-a" },
      glossaryDefaults: undefined,
    };

    expect(() => validatePolystellaEmdashOptions(configured)).toThrow('locale "jp" uses tag "jp"');
    expect(() => validatePolystellaEmdashOptions({ ...configured, localeTags: { jp: "ja", fr: "fr" } })).toThrow(
      "options.localeTags.fr must match a configured catalog locale",
    );
    expect(() => validatePolystellaEmdashOptions({ ...configured, localeTags: { jp: "" } })).toThrow("options.localeTags.jp");

    const descriptor = polystellaEmdash({ ...configured, localeTags: { jp: "ja" } });
    const runtimeOptions = descriptor.options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(runtimeOptions).localeTags).toEqual({ jp: "ja" });
  });

  it("stores only the bundle's inflection rules each locale can use, following localeTags", () => {
    const inflectionRules = {
      en: { words: [["child", "children"]] },
      ja: { suffixes: [["", "たち"]] },
      pt: { suffixes: [["", "s"]] },
      de: { suffixes: [["", "e"]] },
    } as const;
    const glossary = (preferredTranslations: Glossary["preferredTranslations"]) => ({
      version: "1",
      doNotTranslate: [],
      preferredTranslations,
      styleRules: [],
      notes: "",
      inflectionRules,
    });
    const configured: PolystellaEmdashOptions = {
      ...validOptions(),
      catalogs: {
        defaultLocale: "en-US",
        locales: {
          "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" },
          "ja-JP": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/ja-JP.json" },
          jp: { dictionary: { greeting: "Hello" }, filePath: "src/i18n/jp.json" },
          "pt-BR": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/pt-BR.json" },
        },
      },
      localeTags: { jp: "ja" },
      models: { allowed: ["model-a"], defaults: "model-a" },
      glossaryDefaults: {
        "ja-JP": glossary({}),
        jp: glossary({}),
        "pt-BR": glossary({ child: { translation: "criança", inflections: true } }),
      },
    };
    const runtimeOptions = polystellaEmdash(configured).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    const restored = deserializeOptions(runtimeOptions);

    expect(restored.glossaryDefaults?.["ja-JP"]?.inflectionRules).toEqual({ en: inflectionRules.en, ja: inflectionRules.ja });
    expect(restored.glossaryDefaults?.jp?.inflectionRules).toEqual({ en: inflectionRules.en, ja: inflectionRules.ja });
    expect(restored.glossaryDefaults?.["pt-BR"]?.inflectionRules).toEqual({ en: inflectionRules.en, pt: inflectionRules.pt });
    const ptBR = restored.glossaryDefaults?.["pt-BR"];
    if (ptBR === undefined) throw new Error("pt-BR glossary is missing");
    const { glossary: selected } = selectGlossaryForText(ptBR, "The children play.", {
      sourceLocale: "en-US",
      inflectionRules: localeInflectionRules(restored, "pt-BR").rules,
    });
    expect(selected.preferredTranslations).toHaveProperty("child");
  });

  it("stores an empty rule set for a locale whose bundle rules are all for other languages", () => {
    const configured: PolystellaEmdashOptions = {
      ...validOptions(),
      catalogs: {
        defaultLocale: "en-US",
        locales: {
          "en-US": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/en-US.json" },
          "ja-JP": { dictionary: { greeting: "Hello" }, filePath: "src/i18n/ja-JP.json" },
        },
      },
      models: { allowed: ["model-a"], defaults: "model-a" },
      glossaryDefaults: {
        "ja-JP": {
          version: "1",
          doNotTranslate: [],
          preferredTranslations: {},
          styleRules: [],
          notes: "",
          inflectionRules: { de: { suffixes: [["", "e"]] }, pt: { suffixes: [["", "s"]] } },
        },
      },
    };
    const runtimeOptions = polystellaEmdash(configured).options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(runtimeOptions).glossaryDefaults?.["ja-JP"]?.inflectionRules).toEqual({});
  });

  it("merges a locale's bundle rules with the configured ones list by list, and falls back to the configured ones", () => {
    const glossary = { version: "1", doNotTranslate: [], preferredTranslations: {}, styleRules: [], notes: "" };
    const glossaryDefaults = {
      "ja-JP": { ...glossary, inflectionRules: { en: { suffixes: [["", "s"]] }, pt: { words: [["ir", "vá"]] } } as const },
      "de-DE": glossary,
    };
    const configured = { en: { words: [["mouse", "mice"]] }, es: { suffixes: [["z", "ces"]] } } as const;
    expect(localeInflectionRules({ glossaryDefaults, glossaryInflectionRules: configured }, "ja-JP")).toEqual({
      rules: {
        en: { suffixes: [["", "s"]], words: [["mouse", "mice"]] },
        pt: { words: [["ir", "vá"]] },
        es: { suffixes: [["z", "ces"]] },
      },
      replaced: [],
    });
    expect(localeInflectionRules({ glossaryDefaults, glossaryInflectionRules: { pt: { words: [] } } }, "ja-JP").replaced).toEqual([
      `words for "pt"`,
    ]);
    // No bundle rules, an unknown locale or a prototype name: the configured rules, untouched.
    for (const locale of ["de-DE", "fr-FR", "constructor", "__proto__"]) {
      expect(localeInflectionRules({ glossaryDefaults, glossaryInflectionRules: configured }, locale)).toEqual({
        rules: configured,
        replaced: [],
      });
    }
    expect(localeInflectionRules({}, "ja-JP")).toEqual({ rules: undefined, replaced: [] });
  });

  it("validates the catalog block and round-trips it through serialized runtime options", () => {
    const configured: PolystellaEmdashOptions = {
      ...validOptions(),
      catalogs: {
        defaultLocale: "en-US",
        locales: {
          "en-US": { dictionary: { $schema: "https://inlang.com/schema", greeting: "Hello {name}" }, filePath: "src/i18n/en-US.json" },
          "fr-FR": {
            dictionary: { greeting: "Bonjour {name}", plural: [{ match: {} }] } as unknown as EmDashCatalogLocale["dictionary"],
            filePath: "src/i18n/fr-FR.json",
          },
        },
      },
      models: { allowed: ["model-a"], defaults: "model-a" },
      glossaryDefaults: undefined,
    };

    expect(() => validatePolystellaEmdashOptions(configured)).toThrow("got array");
    const catalog = { ignoreKeys: ["\\$schema", "plural"], messageSyntax: "icu" as const };
    const descriptor = polystellaEmdash({ ...configured, catalog });
    const runtimeOptions = descriptor.options;
    if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
    expect(deserializeOptions(runtimeOptions).catalog).toEqual(catalog);

    expect(() => validatePolystellaEmdashOptions({ ...configured, catalog: { ignoreKeys: ["["] } })).toThrow(
      "options.catalog.ignoreKeys contains an invalid regular expression",
    );
    expect(() => validatePolystellaEmdashOptions({ ...configured, catalog: { ignoreKeys: ["plural"], messageSyntax: "inlang" } })).toThrow(
      'options.catalog.messageSyntax must be "polystella" or "icu"',
    );
    expect(() => validatePolystellaEmdashOptions({ ...configured, catalog: { ignoreKeys: ["plural"], nope: true } })).toThrow(
      "options.catalog.nope",
    );
  });

  it("omits catalog from serialized runtime options unless it is set, and keeps an empty block empty", () => {
    const serialized = (catalog?: PolystellaEmdashOptions["catalog"]): Record<string, unknown> => {
      const runtimeOptions = polystellaEmdash({ ...validOptions(), ...(catalog === undefined ? {} : { catalog }) }).options;
      if (runtimeOptions === undefined) throw new Error("descriptor options are missing");
      return JSON.parse((runtimeOptions as { serialized: string }).serialized) as Record<string, unknown>;
    };

    expect("catalog" in serialized()).toBe(false);
    expect(serialized({}).catalog).toEqual({});
    expect(serialized({ ignoreKeys: [] }).catalog).toEqual({ ignoreKeys: [] });
    expect(serialized({ messageSyntax: "polystella" }).catalog).toEqual({ messageSyntax: "polystella" });
    // Only translate-ui reads contextFile; the plugin accepts it so a shared catalog block validates.
    expect(serialized({ messageSyntax: "icu", contextFile: "i18n/hints.json" }).catalog).toEqual({ messageSyntax: "icu" });
  });

  it("rejects malformed catalog blocks", () => {
    const configured = validOptions();
    const invalid = (catalog: unknown) => validatePolystellaEmdashOptions({ ...configured, catalog });
    expect(() => invalid(null)).toThrow("options.catalog");
    expect(() => invalid([])).toThrow("options.catalog");
    expect(() => invalid({ ignoreKeys: "plural" })).toThrow("options.catalog.ignoreKeys must be an array");
    expect(() => invalid({ ignoreKeys: [/plural/] })).toThrow("not RegExp objects");
    expect(() => invalid({ ignoreKeys: [""] })).toThrow("non-empty");
    expect(() => invalid({ ignoreKeys: ["a)|(.*"] })).toThrow("invalid regular expression");
    expect(() => invalid({ contextFile: "" })).toThrow("options.catalog.contextFile must be a non-empty string");
    expect(() => invalid({})).not.toThrow();
    expect(() => invalid({ ignoreKeys: [] })).not.toThrow();
  });

  it("rejects unknown provider properties instead of serializing them", () => {
    const configured = {
      ...validOptions(),
      provider: {
        kind: "workers-ai-http",
        accountIdEnv: "CLOUDFLARE_ACCOUNT_ID",
        apiTokenEnv: "CLOUDFLARE_WORKERS_AI_TOKEN",
        apiToken: "secret-token",
      },
    } as unknown as PolystellaEmdashOptions;

    expect(() => polystellaEmdash(configured)).toThrow("options.provider.apiToken is not supported");
  });
});
