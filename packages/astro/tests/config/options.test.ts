import { describe, expect, it } from "vitest";

import { resolveOptions, type AstroI18nLike } from "../../src/config/options.js";

/**
 * Contract tests for the locale derivation introduced when PolyStella
 * stopped owning `defaultLocale`/`locales` and started reading them
 * from Astro's `config.i18n` instead.
 *
 * The split between "PolyStella options" (zod-validated) and "locale
 * fields" (derived) means `resolveOptions` has two distinct failure
 * surfaces and we want both pinned: a missing/malformed `i18n` block
 * must produce a copy-pasteable error, and a happy `i18n` block must
 * yield the canonical `(defaultLocale, locales)` shape every other
 * substep consumes via `resolved`.
 */

const MINIMAL_USER_OPTS = {} as const;

const HAPPY_I18N: AstroI18nLike = {
  defaultLocale: "en-US",
  locales: ["en-US", "pt-BR", "ja-JP"],
  routing: { prefixDefaultLocale: false },
};

describe("resolveOptions — locale derivation from Astro's i18n config", () => {
  it("derives defaultLocale and target locales (default filtered out) from a happy i18n block", () => {
    const resolved = resolveOptions(MINIMAL_USER_OPTS, HAPPY_I18N);
    expect(resolved.defaultLocale).toBe("en-US");
    expect(resolved.locales).toEqual(["pt-BR", "ja-JP"]);
  });

  it("preserves the order of i18n.locales when filtering out the default", () => {
    const resolved = resolveOptions(MINIMAL_USER_OPTS, {
      defaultLocale: "en-US",
      locales: ["pt-BR", "en-US", "ja-JP"],
    });
    // Order from i18n.locales matters: it's the order Astro's router
    // and our staging writer iterate in, so a stable derivation keeps
    // build logs and prune behaviour deterministic across runs.
    expect(resolved.locales).toEqual(["pt-BR", "ja-JP"]);
  });

  it("merges the rest of the user-supplied options through unchanged", () => {
    const resolved = resolveOptions({ sourceDir: "./custom-content", overridesDir: "./custom-overrides" }, HAPPY_I18N);
    expect(resolved.sourceDir).toBe("./custom-content");
    expect(resolved.overridesDir).toBe("./custom-overrides");
    // Sanity: derivation didn't clobber the rest of the resolved shape.
    expect(resolved.defaultLocale).toBe("en-US");
    expect(resolved.locales).toEqual(["pt-BR", "ja-JP"]);
  });
});

describe("resolveOptions — Astro i18n cross-check failures", () => {
  it("throws with a copy-pasteable starter block when config.i18n is missing", () => {
    expect(() => resolveOptions(MINIMAL_USER_OPTS, undefined)).toThrowError(
      // We deliberately assert on the recognisable shape of the starter
      // block — that's the operator-facing contract this milestone
      // promises. If the wording ever drifts, this test should drift
      // with it (and a human reviewer should sanity-check the change).
      /i18n: \{[\s\S]+defaultLocale: "en-US"[\s\S]+locales: \[/,
    );
  });

  it("throws when defaultLocale is missing from i18n.locales", () => {
    expect(() =>
      resolveOptions(MINIMAL_USER_OPTS, {
        defaultLocale: "en-US",
        locales: ["pt-BR", "ja-JP"],
      }),
    ).toThrowError(/i18n\.locales` must include `defaultLocale`/);
  });

  it("throws when i18n.locales contains object-form entries", () => {
    expect(() =>
      resolveOptions(MINIMAL_USER_OPTS, {
        defaultLocale: "en-US",
        locales: ["en-US", { path: "pt", codes: ["pt-BR", "pt-PT"] }],
      } as AstroI18nLike),
    ).toThrowError(/object-form entries.*only supports plain string locales/);
  });

  it('rejects routing: "manual"', () => {
    expect(() =>
      resolveOptions(MINIMAL_USER_OPTS, {
        ...HAPPY_I18N,
        routing: "manual",
      }),
    ).toThrowError(/routing: "manual"` is not supported/);
  });

  it("throws when i18n.locales is empty", () => {
    expect(() =>
      resolveOptions(MINIMAL_USER_OPTS, {
        defaultLocale: "en-US",
        locales: [],
      }),
    ).toThrowError(/`i18n\.locales` is required/);
  });

  it("throws when i18n.locales contains duplicates", () => {
    expect(() =>
      resolveOptions(MINIMAL_USER_OPTS, {
        defaultLocale: "en-US",
        locales: ["en-US", "pt-BR", "pt-BR"],
      }),
    ).toThrowError(/contains duplicates: pt-BR/);
  });

  it("aggregates user-options and i18n issues into a single error", () => {
    // `concurrency: 0` violates the schema (positive int required) and
    // the i18n block is missing — both should appear in the same
    // throw, so the operator fixes everything in one pass instead of
    // playing whack-a-mole.
    let caught: Error | undefined;
    try {
      resolveOptions({ concurrency: 0 }, undefined);
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).toBeDefined();
    expect(caught!.message).toMatch(/Invalid PolyStella options/);
    expect(caught!.message).toMatch(/Invalid Astro `i18n` config/);
  });
});

describe("resolveOptions — option-surface", () => {
  it('rejects mode: "starlight"', () => {
    expect(() => resolveOptions({ mode: "starlight" }, HAPPY_I18N)).toThrowError(/mode: "starlight" is not yet supported/);
  });

  it('accepts mode: "auto" (the default)', () => {
    const resolved = resolveOptions({ mode: "auto" }, HAPPY_I18N);
    expect(resolved.mode).toBe("auto");
  });

  it('accepts mode: "standalone"', () => {
    const resolved = resolveOptions({ mode: "standalone" }, HAPPY_I18N);
    expect(resolved.mode).toBe("standalone");
  });

  it("rejects the removed `failOnMissingCredentials` option (strict schema)", () => {
    // The schema is strict, so passing the removed option name
    // surfaces the deprecation as a parse error rather than silently
    // ignoring it. Operators upgrading from a draft that had the
    // option get a clear "this is gone" signal.
    expect(() => resolveOptions({ failOnMissingCredentials: true } as Record<string, unknown>, HAPPY_I18N)).toThrowError(
      /failOnMissingCredentials/,
    );
  });

  it("defaults `concurrency` to 4", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.concurrency).toBe(4);
  });

  it("defaults `fallback` to default-locale", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.fallback).toBe("default-locale");
  });

  it("defaults `localeTags` to {} and accepts a map for declared locales", () => {
    expect(resolveOptions({}, HAPPY_I18N).localeTags).toEqual({});
    const i18n: AstroI18nLike = { defaultLocale: "en", locales: ["en", "jp", "es-la"] };
    expect(resolveOptions({ localeTags: { jp: "ja", "es-la": "es-419" } }, i18n).localeTags).toEqual({ jp: "ja", "es-la": "es-419" });
  });

  it("rejects locales whose tag Intl does not recognise, malformed tags and undeclared keys", () => {
    const i18n: AstroI18nLike = { defaultLocale: "en", locales: ["en", "jp"] };
    expect(() => resolveOptions({}, i18n)).toThrow(/Invalid `localeTags`[\s\S]*locale "jp" uses tag "jp"/);
    expect(() => resolveOptions({ localeTags: { jp: "ja_JP" } }, i18n)).toThrow(/"ja_JP", which is not a valid BCP 47 tag/);
    expect(() => resolveOptions({ localeTags: { jp: "ja", fr: "fr" } }, i18n)).toThrow(
      /localeTags key "fr" is not one of the configured locales/,
    );
    expect(() => resolveOptions({ localeTags: { jp: "" } }, i18n)).toThrow(/localeTags\.jp/);
  });

  it("defaults `noTranslateBehavior` to fallback", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.noTranslateBehavior).toBe("fallback");
  });

  it('defaults markdown.parser to "satteri"', () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.markdown.parser).toBe("satteri");
  });

  it('accepts markdown.parser: "remark" as the legacy parser escape hatch', () => {
    const resolved = resolveOptions({ markdown: { parser: "remark" } }, HAPPY_I18N);
    expect(resolved.markdown.parser).toBe("remark");
  });

  it("rejects unknown markdown.parser values", () => {
    expect(() => resolveOptions({ markdown: { parser: "other" } }, HAPPY_I18N)).toThrowError(/markdown\.parser/);
  });

  it("accepts HTTP and R2 glossary sources", () => {
    expect(resolveOptions({ glossary: { http: { url: "https://example.com/{locale}.yaml" } } }, HAPPY_I18N).glossary).toEqual({
      http: { url: "https://example.com/{locale}.yaml" },
    });
    expect(
      resolveOptions(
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
        HAPPY_I18N,
      ).glossary,
    ).toMatchObject({ r2: { bucket: "glossaries", key: "{locale}.yaml" } });
  });

  it("accepts a glossary bundle and rejects mixing it with another source", () => {
    const bundle = { url: "https://example.com/blog.json", headers: { "CF-Access-Client-Secret": "secret" } };
    const inflectionRules = { es: { suffixes: [["", "s"]] as [string, string][] } };
    expect(resolveOptions({ glossary: { bundle, matchInflections: true, inflectionRules } }, HAPPY_I18N).glossary).toEqual({
      bundle,
      matchInflections: true,
      inflectionRules,
    });
    expect(() =>
      resolveOptions({ glossary: { bundle, http: { url: "https://example.com/{locale}.yaml" } } } as Record<string, unknown>, HAPPY_I18N),
    ).toThrowError(/glossary/);
  });

  it("rejects mixed or unknown glossary sources", () => {
    expect(() =>
      resolveOptions(
        { glossary: { file: "./{locale}.yaml", http: { url: "https://example.com/{locale}.yaml" } } } as Record<string, unknown>,
        HAPPY_I18N,
      ),
    ).toThrowError(/glossary/);
    expect(() =>
      resolveOptions({ glossary: { htp: { url: "https://example.com/{locale}.yaml" } } } as Record<string, unknown>, HAPPY_I18N),
    ).toThrowError(/glossary/);
    expect(() => resolveOptions({ glossary: { file: "./{locale}.yaml", http: undefined } }, HAPPY_I18N)).not.toThrow();
  });

  it("accepts entry flags and translation arrays on inline glossary entries and rejects invalid ones", () => {
    const inline = (doNotTranslate: unknown[], preferredTranslations: Record<string, unknown> = {}) =>
      ({ glossary: { inline: { "pt-BR": { doNotTranslate, preferredTranslations } } } }) as Record<string, unknown>;
    const valid = inline([{ term: "Tunnel", inflections: true, ignoreCase: true, warnOnly: false }], {
      Enabled: { translation: ["ativado", "ativada"], inflections: true },
      edge: { translation: "borda", warnOnly: true },
    });
    expect(resolveOptions(valid, HAPPY_I18N).glossary).toEqual(valid.glossary);
    expect(() => resolveOptions(inline([{ term: "Tunnel", inflections: "yes" }]), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(inline([], { policy: { translation: "politique", ignoreCase: 1 } }), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(inline([], { Enabled: { translation: [] } }), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(inline([{ term: "Tunnel", warnOnly: "yes" }]), HAPPY_I18N)).toThrowError(/glossary/);
  });

  it("names the new field when a glossary option or entry uses an old name", () => {
    expect(() =>
      resolveOptions({ glossary: { file: "./{locale}.yaml", pluralRules: { es: [["", "s"]] } } } as Record<string, unknown>, HAPPY_I18N),
    ).toThrowError(/glossary: Unrecognized key: "pluralRules"; pluralRules was renamed to inflectionRules/);
    const inline = (entry: unknown) => ({ glossary: { inline: { "pt-BR": { doNotTranslate: [entry] } } } }) as Record<string, unknown>;
    expect(() => resolveOptions(inline({ term: "API", matchCase: true }), HAPPY_I18N)).toThrowError(
      /doNotTranslate\.0: Unrecognized key: "matchCase"; matchCase was replaced by ignoreCase/,
    );
    expect(() => resolveOptions(inline({ term: "API", plurals: true }), HAPPY_I18N)).toThrowError(/plurals was renamed to inflections/);
  });

  it("accepts glossary.matchInflections, glossary.inflectionRules and provider.maxPromptTokens", () => {
    const inflectionRules = {
      es: {
        suffixes: [
          ["", "s"],
          ["z", "ces"],
        ] as [string, string][],
      },
      pl: { words: [["nowy", "nowa", "nowe"]] },
    };
    expect(resolveOptions({ glossary: { file: "./{locale}.yaml", matchInflections: true, inflectionRules } }, HAPPY_I18N).glossary).toEqual(
      {
        file: "./{locale}.yaml",
        matchInflections: true,
        inflectionRules,
      },
    );
    const withRules = (rules: unknown) => ({ glossary: { file: "./{locale}.yaml", inflectionRules: rules } }) as Record<string, unknown>;
    expect(() => resolveOptions(withRules({ "es-MX": {} }), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(withRules({ es: { suffixes: [["z", ""]] } }), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(withRules({ es: [["", "s"]] }), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(withRules({ en: { words: [["child"]] } }), HAPPY_I18N)).toThrowError(/glossary/);
    expect(() => resolveOptions(withRules({ en: { words: [["Child", "Children"]] } }), HAPPY_I18N)).toThrowError(/glossary/);
    const provider = { kind: "anthropic", apiKey: "sk-ant-test", model: "claude-3-5-haiku-latest", maxPromptTokens: 12000 } as const;
    expect(resolveOptions({ provider }, HAPPY_I18N).provider).toMatchObject({ maxPromptTokens: 12000 });
    expect(() => resolveOptions({ provider: { ...provider, maxPromptTokens: 0 } }, HAPPY_I18N)).toThrowError(/maxPromptTokens/);
  });

  it("accepts provider.prices on both providers and rejects bad ones", () => {
    const prices = { "@cf/m": { inputPerMillion: 0.1, outputPerMillion: 0.5, cachedInputPerMillion: 0.02 } };
    const workers = { kind: "workers-ai", accountId: "a", apiToken: "t", model: "@cf/m", prices } as const;
    expect(resolveOptions({ provider: workers }, HAPPY_I18N).provider).toMatchObject({ prices });
    expect(resolveOptions({ provider: { kind: "anthropic", apiKey: "k", model: "claude", prices } }, HAPPY_I18N).provider).toMatchObject({
      prices,
    });
    const bad = (value: unknown) => () => resolveOptions({ provider: { ...workers, prices: value } } as never, HAPPY_I18N);
    expect(bad({ m: { inputPerMillion: 1 } })).toThrowError(/outputPerMillion/);
    expect(bad({ m: { inputPerMillion: -1, outputPerMillion: 1 } })).toThrowError(/inputPerMillion/);
    expect(bad({ m: { inputPerMillion: 1, outputPerMillion: 1, extra: 1 } })).toThrowError(/extra|Unrecognized/);
  });
});

describe("resolveOptions — routes normalisation", () => {
  // The `routes` field accepts either bare strings (`"src/pages/x.astro"`)
  // or full objects (`{ source, imports }`) so the user can opt into
  // per-route shim CSS imports incrementally. The schema normalises
  // both shapes to the object form so the integration's shim-creation
  // loop has one shape to consume.

  it("normalises bare-string entries to { source, imports: [] }", () => {
    const resolved = resolveOptions({ routes: ["src/pages/index.astro", "src/pages/[slug].astro"] }, HAPPY_I18N);
    expect(resolved.routes).toEqual([
      { source: "src/pages/index.astro", imports: [] },
      { source: "src/pages/[slug].astro", imports: [] },
    ]);
  });

  it("preserves object-form entries with imports", () => {
    const resolved = resolveOptions(
      {
        routes: [
          {
            source: "src/pages/[slug].astro",
            imports: ["./src/styles/global.css"],
          },
        ],
      },
      HAPPY_I18N,
    );
    expect(resolved.routes).toEqual([
      {
        source: "src/pages/[slug].astro",
        imports: ["./src/styles/global.css"],
      },
    ]);
  });

  it("treats object-form entries without `imports` as having an empty list", () => {
    const resolved = resolveOptions({ routes: [{ source: "src/pages/about.astro" }] }, HAPPY_I18N);
    expect(resolved.routes).toEqual([{ source: "src/pages/about.astro", imports: [] }]);
  });

  it("supports mixed bare-string + object-form in the same array", () => {
    const resolved = resolveOptions(
      {
        routes: [
          "src/pages/index.astro",
          {
            source: "src/pages/[slug].astro",
            imports: ["./src/styles/global.css"],
          },
        ],
      },
      HAPPY_I18N,
    );
    expect(resolved.routes).toEqual([
      { source: "src/pages/index.astro", imports: [] },
      {
        source: "src/pages/[slug].astro",
        imports: ["./src/styles/global.css"],
      },
    ]);
  });

  it("rejects object-form entries with unknown keys (strict schema)", () => {
    // zod's union surfaces a generic `Invalid input` for the route
    // entry when neither the bare-string nor the strict-object
    // variant matches. The exact wording isn't load-bearing — what
    // matters is that the operator gets a configuration error
    // pointed at `routes.0` rather than silent acceptance of a
    // typo'd field name.
    expect(() =>
      resolveOptions(
        {
          routes: [
            {
              source: "src/pages/x.astro",
              importz: ["./typo.css"], // typo of `imports`
            },
          ],
        } as Record<string, unknown>,
        HAPPY_I18N,
      ),
    ).toThrowError(/routes\.0/);
  });

  it("defaults `routesImports` to an empty array", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.routesImports).toEqual([]);
  });

  it("accepts a `routesImports` list", () => {
    const resolved = resolveOptions(
      {
        routesImports: ["./src/styles/global.css"],
      },
      HAPPY_I18N,
    );
    expect(resolved.routesImports).toEqual(["./src/styles/global.css"]);
  });
});

describe("resolveOptions — per-format keys/urls", () => {
  // The redesigned per-format blocks: every format has a `keys` map
  // (translatable scalars) and a `urls` map (URL fields to rewrite).
  // The cross-check rejects a path listed in BOTH maps for the same
  // glob — translation + URL rewriting on the same field is never
  // intentional.

  it("accepts well-formed markdown / toml blocks with disjoint keys and urls", () => {
    const resolved = resolveOptions(
      {
        markdown: {
          keys: { "publications/**": ["title", "metaDescription"] },
          urls: { "publications/**": ["heroImage"] },
        },
        toml: {
          keys: { "site.toml": ["main.featuredResearch.title"] },
          urls: { "site.toml": ["main.featuredResearch.link"] },
        },
      },
      HAPPY_I18N,
    );
    expect(resolved.markdown.keys["publications/**"]).toEqual(["title", "metaDescription"]);
    expect(resolved.markdown.urls["publications/**"]).toEqual(["heroImage"]);
    expect(resolved.toml.urls["site.toml"]).toEqual(["main.featuredResearch.link"]);
  });

  it("defaults markdown / toml blocks to empty maps when omitted", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.markdown.keys).toEqual({});
    expect(resolved.markdown.urls).toEqual({});
    expect(resolved.toml.keys).toEqual({});
    expect(resolved.toml.urls).toEqual({});
  });

  it("rejects a path listed in both keys and urls for the same markdown glob", () => {
    expect(() =>
      resolveOptions(
        {
          markdown: {
            keys: { "publications/**": ["heroImage"] },
            urls: { "publications/**": ["heroImage"] },
          },
        },
        HAPPY_I18N,
      ),
    ).toThrowError(/markdown.*publications\/\*\*.*heroImage.*both/i);
  });

  it("rejects a path listed in both keys and urls for the same toml glob", () => {
    expect(() =>
      resolveOptions(
        {
          toml: {
            keys: { "site.toml": ["main.featuredResearch.link"] },
            urls: { "site.toml": ["main.featuredResearch.link"] },
          },
        },
        HAPPY_I18N,
      ),
    ).toThrowError(/toml.*site\.toml.*main\.featuredResearch\.link.*both/i);
  });

  it("does NOT reject the same path in keys for one glob and urls for another", () => {
    // Cross-glob overlap is fine — each glob is its own contract.
    expect(() =>
      resolveOptions(
        {
          markdown: {
            keys: { "publications/**": ["title"] },
            urls: { "people/**": ["title"] },
          },
        },
        HAPPY_I18N,
      ),
    ).not.toThrow();
  });

  it("rejects unknown fields inside the markdown block (strict)", () => {
    // The block is `.strict()` — typo'd field names surface as errors.
    expect(() =>
      resolveOptions(
        {
          markdown: { keys: {}, urls: {}, frontmatter: {} } as Record<string, unknown>,
        },
        HAPPY_I18N,
      ),
    ).toThrowError();
  });
});

describe("resolveOptions — noPrefixUrls", () => {
  it("defaults to an empty array", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.noPrefixUrls).toEqual([]);
  });

  it("accepts a list of glob strings", () => {
    const resolved = resolveOptions({ noPrefixUrls: ["/api-docs", "/api-docs/**", "/legal/*"] }, HAPPY_I18N);
    expect(resolved.noPrefixUrls).toEqual(["/api-docs", "/api-docs/**", "/legal/*"]);
  });
});

describe("resolveOptions — middleware flag", () => {
  it("defaults to true (middleware auto-registered)", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.middleware).toBe(true);
  });

  it("accepts explicit false (consumer wants manual composition)", () => {
    const resolved = resolveOptions({ middleware: false }, HAPPY_I18N);
    expect(resolved.middleware).toBe(false);
  });
});

describe("resolveOptions — markdown.contextKeys", () => {
  // Plain map of glob → frontmatter keys whose source-language values
  // feed the per-batch DOCUMENT CONTEXT block. Distinct from `keys`
  // (translated) and `urls` (rewritten). Default `{}` so existing
  // configs see no change in behaviour. NOT in the cache-key hash.

  it("defaults to an empty map (opt-in feature, no behaviour change)", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);
    expect(resolved.markdown.contextKeys).toEqual({});
  });

  it("accepts a well-formed glob → keys map and round-trips it", () => {
    const resolved = resolveOptions(
      {
        markdown: {
          keys: { "publications/**": ["title", "metaDescription"] },
          contextKeys: { "publications/**": ["title", "excerpt"] },
        },
      },
      HAPPY_I18N,
    );
    expect(resolved.markdown.contextKeys["publications/**"]).toEqual(["title", "excerpt"]);
  });

  it("allows a key to appear in both `keys` and `contextKeys` (translate + frame)", () => {
    // Common case: title gets translated AND used as document
    // context. The cross-check only forbids overlap between `keys`
    // and `urls`, not between `keys` and `contextKeys`.
    expect(() =>
      resolveOptions(
        {
          markdown: {
            keys: { "publications/**": ["title"] },
            contextKeys: { "publications/**": ["title"] },
          },
        },
        HAPPY_I18N,
      ),
    ).not.toThrow();
  });

  it("rejects malformed shapes (array instead of map)", () => {
    expect(() =>
      resolveOptions(
        {
          markdown: {
            keys: {},
            contextKeys: ["title"] as unknown as Record<string, string[]>,
          },
        },
        HAPPY_I18N,
      ),
    ).toThrowError();
  });
});

describe("resolveOptions — markdown.mdx", () => {
  it("defaults to an empty MDX config with no recipes", () => {
    const resolved = resolveOptions({}, HAPPY_I18N);

    expect(resolved.markdown.mdx).toEqual({ recipes: [] });
  });

  it("accepts HTML attributes, component rules, data rules, and recipes", () => {
    const resolved = resolveOptions(
      {
        markdown: {
          mdx: {
            htmlAttributes: { "*": ["alt"], button: ["aria-label"] },
            components: {
              Callout: { children: true, props: ["title"] },
              CodeBlock: { children: false, props: [] },
            },
            data: {
              "docs/**": {
                features: ["[].title", "[].description"],
              },
            },
            recipes: [
              {
                components: {
                  Badge: { children: true },
                },
              },
              {
                include: ["docs/**"],
                use: {
                  data: {
                    "docs/**": {
                      faqs: ["[].question", "[].answer"],
                    },
                  },
                },
              },
            ],
          },
        },
      },
      HAPPY_I18N,
    );

    expect(resolved.markdown.mdx.htmlAttributes?.button).toEqual(["aria-label"]);
    expect(resolved.markdown.mdx.components?.Callout?.props).toEqual(["title"]);
    expect(resolved.markdown.mdx.data?.["docs/**"]?.features).toEqual(["[].title", "[].description"]);
    expect(resolved.markdown.mdx.recipes).toHaveLength(2);
  });

  it("rejects unknown fields inside MDX config", () => {
    expect(() =>
      resolveOptions(
        {
          markdown: {
            mdx: { widgets: {} } as Record<string, unknown>,
          },
        },
        HAPPY_I18N,
      ),
    ).toThrowError();
  });

  it("rejects unknown fields inside component rules", () => {
    expect(() =>
      resolveOptions(
        {
          markdown: {
            mdx: {
              components: {
                Callout: { children: true, propz: ["title"] } as Record<string, unknown>,
              },
            },
          },
        },
        HAPPY_I18N,
      ),
    ).toThrowError();
  });
});

describe("resolveOptions — provider.batchInputTokenBudget", () => {
  // Soft cap on per-batch input tokens. Sized to leave room for the
  // model's response within `maxTokens`. Provider-agnostic — lives on
  // both branches of the discriminated union.

  it("defaults to 4000 on the workers-ai branch", () => {
    const resolved = resolveOptions(
      {
        provider: {
          kind: "workers-ai",
          accountId: "acct",
          apiToken: "tok",
          model: "@cf/meta/llama-3.1-8b-instruct",
        },
      },
      HAPPY_I18N,
    );
    if (resolved.provider?.kind === "workers-ai") {
      expect(resolved.provider.batchInputTokenBudget).toBe(4000);
    }
  });

  it("defaults to 4000 on the anthropic branch", () => {
    const resolved = resolveOptions(
      {
        provider: {
          kind: "anthropic",
          apiKey: "sk-ant-test",
          model: "claude-3-5-haiku-latest",
        },
      },
      HAPPY_I18N,
    );
    if (resolved.provider?.kind === "anthropic") {
      expect(resolved.provider.batchInputTokenBudget).toBe(4000);
    }
  });

  it("accepts an explicit positive integer", () => {
    const resolved = resolveOptions(
      {
        provider: {
          kind: "workers-ai",
          accountId: "acct",
          apiToken: "tok",
          model: "@cf/meta/llama-3.1-8b-instruct",
          batchInputTokenBudget: 2500,
        },
      },
      HAPPY_I18N,
    );
    if (resolved.provider?.kind === "workers-ai") {
      expect(resolved.provider.batchInputTokenBudget).toBe(2500);
    }
  });

  it("rejects 0, negative integers, and non-integers", () => {
    const baseProvider = {
      kind: "workers-ai" as const,
      accountId: "acct",
      apiToken: "tok",
      model: "@cf/meta/llama-3.1-8b-instruct",
    };
    expect(() => resolveOptions({ provider: { ...baseProvider, batchInputTokenBudget: 0 } }, HAPPY_I18N)).toThrowError();
    expect(() => resolveOptions({ provider: { ...baseProvider, batchInputTokenBudget: -1 } }, HAPPY_I18N)).toThrowError();
    expect(() => resolveOptions({ provider: { ...baseProvider, batchInputTokenBudget: 1.5 } }, HAPPY_I18N)).toThrowError();
  });
});

describe("resolveOptions — provider model settings", () => {
  const workersAi = { kind: "workers-ai", accountId: "acct", apiToken: "tok", model: "@cf/meta/llama-3.1-8b-instruct" };
  const anthropic = { kind: "anthropic", apiKey: "sk-ant-test", model: "claude-sonnet-4-6" };

  it("leaves temperature and timeouts unset by default", () => {
    for (const provider of [workersAi, anthropic]) {
      const resolved = resolveOptions({ provider }, HAPPY_I18N).provider;
      expect(resolved).not.toHaveProperty("temperature");
      expect(resolved).not.toHaveProperty("timeoutMs");
    }
  });

  it("accepts temperature and the three timeouts on both providers", () => {
    const settings = { temperature: 0.2, timeoutMs: 120_000, firstTokenTimeoutMs: 20_000, idleTimeoutMs: 10_000 };
    for (const provider of [workersAi, anthropic]) {
      expect(resolveOptions({ provider: { ...provider, ...settings } }, HAPPY_I18N).provider).toMatchObject(settings);
    }
  });

  it("rejects an out-of-range temperature and non-positive timeouts", () => {
    expect(() => resolveOptions({ provider: { ...workersAi, temperature: -1 } }, HAPPY_I18N)).toThrow(/provider\.temperature/);
    expect(() => resolveOptions({ provider: { ...anthropic, temperature: 1.5 } }, HAPPY_I18N)).toThrow(/provider\.temperature/);
    for (const key of ["timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"]) {
      expect(() => resolveOptions({ provider: { ...workersAi, [key]: 0 } }, HAPPY_I18N)).toThrow(new RegExp(`provider\\.${key}`));
    }
  });

  it("refuses a temperature for a model that rejects it, naming the model", () => {
    expect(() => resolveOptions({ provider: { ...anthropic, model: "claude-opus-4-8", temperature: 0.5 } }, HAPPY_I18N)).toThrow(
      /provider\.temperature: model "claude-opus-4-8" \(default\) does not accept a temperature/,
    );
    expect(() =>
      resolveOptions(
        { provider: { ...anthropic, model: { default: "claude-sonnet-4-6", "pt-BR": "claude-opus-4-8" }, temperature: 0.5 } },
        HAPPY_I18N,
      ),
    ).toThrow(/model "claude-opus-4-8" \(locale pt-BR\)/);
    expect(resolveOptions({ provider: { ...anthropic, model: "claude-opus-4-8" } }, HAPPY_I18N).provider).toBeDefined();
  });
});
