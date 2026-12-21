import type { GLOSSARY_ENTRY_FLAGS } from "@cloudflare/polystella-core";
import { checkLocaleTags, formatLocaleTagIssues } from "@cloudflare/polystella-core/catalog";
import { modelAcceptsTemperature } from "@cloudflare/polystella-core/providers";
import { z } from "astro/zod";

import { DEFAULT_R2_KEY_PREFIX } from "../storage/paths.js";

/**
 * PolyStella options schema. `defaultLocale` / `locales` are derived
 * from Astro's `config.i18n` (single source of truth, see
 * `resolveOptions`). `r2` and `provider` are zod-optional so dry-run
 * / parse / glossary work can proceed without credentials; enforced
 * required at point of consumption.
 */

const r2OptionsSchema = z.object({
  accountId: z.string().min(1, "r2.accountId is required").describe("Cloudflare account ID owning the R2 bucket."),
  bucket: z.string().min(1, "r2.bucket is required").describe("R2 bucket name where cached translations are stored."),
  prefix: z
    .string()
    .default(DEFAULT_R2_KEY_PREFIX)
    .describe("Key prefix inside the bucket. Must end with `/`. Used to isolate branches via `previews/<branch>/i18n/`."),
  accessKeyId: z.string().min(1, "r2.accessKeyId is required").describe("R2 access key id (S3-compatible credential)."),
  secretAccessKey: z.string().min(1, "r2.secretAccessKey is required").describe("R2 secret access key (S3-compatible credential)."),
  endpoint: z
    .string()
    .url()
    .optional()
    .describe("Override the default R2 endpoint (`https://<accountId>.r2.cloudflarestorage.com`). Useful for testing."),
  /**
   * Skip PUTs and the post-translation prune. GETs against `prefix`
   * and `readFallbackPrefixes` still happen. Canonical use: preview-
   * branch builds that read main's translations but don't write back.
   */
  readOnly: z
    .boolean()
    .default(false)
    .describe(
      "Skip PUTs and the post-translation prune; GETs still happen. Canonical use: preview builds that consume main's cache without writing back.",
    ),
  /**
   * Additional prefixes consulted on cache miss. First hit wins.
   * Bytes are returned verbatim — NOT promoted into the primary
   * prefix. Each entry MUST end with `/`. Used for branch isolation
   * (e.g. `previews/<branch>/i18n/` + `readFallbackPrefixes: ["i18n/"]`).
   */
  readFallbackPrefixes: z
    .array(z.string())
    .default([])
    .describe(
      "Additional prefixes consulted on cache miss. First hit wins; bytes are NOT promoted into the primary prefix. Each entry must end with `/`.",
    ),
  /**
   * Per (locale, sourcePath), keep only N most-recent hash variants.
   * `false` disables pruning.
   */
  keepLastN: z
    .union([z.number().int().positive(), z.literal(false)])
    .default(5)
    .describe("Per (locale, sourcePath), keep only N most-recent hash variants. `false` disables pruning."),
  /**
   * Pre-list every cache key per locale at the start of the live
   * phase. The per-pair "is it cached?" check then becomes an
   * O(1) `Set.has` lookup instead of an R2 GET round-trip. Default
   * `true` because the win is large for hit-heavy builds (typical
   * production case). Set `false` for very large caches (10k+ keys
   * per locale) where the upfront list cost dominates.
   */
  bulkListOnStart: z
    .boolean()
    .default(true)
    .describe(
      "Pre-list every cache key per locale at the start of the live phase, turning per-pair cache checks into in-memory lookups. Disable for caches with 10k+ keys per locale where the list cost dominates.",
    ),
});

const maxPromptTokensSchema = z
  .number()
  .int()
  .positive()
  .optional()
  .describe(
    "Ceiling for one whole prompt (instructions, matched glossary terms, style rules, notes, document context, section headings and segments), default 8000. A batch over it is split; a single segment over it fails.",
  );

const pricesSchema = z
  .record(
    z.string().min(1),
    z
      .object({
        inputPerMillion: z.number().nonnegative(),
        outputPerMillion: z.number().nonnegative(),
        cachedInputPerMillion: z.number().nonnegative().optional(),
      })
      .strict(),
  )
  .optional()
  .describe(
    "USD list prices per million tokens, keyed by model id, for estimated costs (tokens × list price) in the build log and report. Workers AI models default to the Workers AI catalog's prices.",
  );

const temperatureDescription =
  "Sampling temperature. Default: not sent, so the model uses its own. Refused for a model that rejects it. Not part of the cache key.";

const timeoutSchema = (description: string) => z.number().int().positive().optional().describe(`${description} Not part of the cache key.`);

const workersAiModelSettingsShape = {
  temperature: z.number().min(0).optional().describe(temperatureDescription),
  timeoutMs: timeoutSchema(
    "Stop waiting for one model reply after this many milliseconds and retry. Default: no limit, or 600,000 for a streamed reply (DeepSeek and GLM stream by default).",
  ),
  firstTokenTimeoutMs: timeoutSchema(
    "Fail a streamed reply when no token arrives this many milliseconds after the request. Default: 60,000. Only DeepSeek and GLM replies stream.",
  ),
  idleTimeoutMs: timeoutSchema(
    "Fail a streamed reply when this many milliseconds pass between tokens. Default: 30,000. Only DeepSeek and GLM replies stream.",
  ),
};

const anthropicModelSettingsShape = {
  temperature: z.number().min(0).max(1).optional().describe(temperatureDescription),
  timeoutMs: timeoutSchema(
    "Stop waiting for one model reply after this many milliseconds and retry. Default: no limit, or 600,000 once the reply streams.",
  ),
  firstTokenTimeoutMs: timeoutSchema(
    "Stream the reply and fail it when no token arrives this many milliseconds after the request. Default: 60,000 once the reply streams.",
  ),
  idleTimeoutMs: timeoutSchema(
    "Stream the reply and fail it when this many milliseconds pass between tokens. Default: 30,000 once the reply streams.",
  ),
};

const workersAiProviderSchema = z.object({
  kind: z.literal("workers-ai").describe("Discriminator selecting the Workers AI provider."),
  accountId: z.string().min(1, "provider.accountId is required").describe("Cloudflare account ID that owns the Workers AI usage."),
  apiToken: z.string().min(1, "provider.apiToken is required").describe("Workers AI API token with model-run scope."),
  endpoint: z.string().url().optional().describe("Override the default Workers AI endpoint. Useful for AI Gateway proxies or testing."),
  /**
   * Single model id or per-locale map with a `default` key. Model id
   * is part of the cache key — changing it invalidates that locale's
   * cached translations.
   */
  model: z
    .union([z.string().min(1), z.object({ default: z.string().min(1) }).catchall(z.string().min(1))])
    .describe(
      "Single model id (e.g. `@cf/deepseek-ai/deepseek-v4.1-flash-1017`) or per-locale map with a `default` key. Model id is part of the cache key.",
    ),
  /**
   * Max output tokens. Workers AI's default ceiling (~256) truncates
   * multi-segment translations.
   */
  maxTokens: z
    .number()
    .int()
    .positive()
    .default(8192)
    .describe("Max output tokens per call. The Workers AI default (~256) truncates multi-segment translations."),
  ...workersAiModelSettingsShape,
  /**
   * Soft cap on per-batch input tokens. The translation pipeline
   * packs adapter-grouped segments (see `markdownAdapter.groupSegments`)
   * into batches that fit under this budget; sequential batches
   * within a single file each get their own retry budget and their
   * own document-context block. Provider-agnostic — sits here for
   * proximity to `maxTokens`. See ARCHITECTURE.md#translation-batching.
   */
  batchInputTokenBudget: z
    .number()
    .int()
    .positive()
    .default(4000)
    .describe("Soft cap on per-batch input tokens. The pipeline packs adapter-grouped segments into batches that fit under this budget."),
  maxPromptTokens: maxPromptTokensSchema,
  prices: pricesSchema,
});

const anthropicProviderSchema = z.object({
  kind: z.literal("anthropic").describe("Discriminator selecting the Anthropic provider."),
  apiKey: z.string().min(1, "provider.apiKey is required").describe("Anthropic API key."),
  model: z
    .union([z.string().min(1), z.object({ default: z.string().min(1) }).catchall(z.string().min(1))])
    .describe(
      "Single model id (e.g. `claude-3-5-sonnet-latest`) or per-locale map with a `default` key. Model id is part of the cache key.",
    ),
  /** Max output tokens per call. */
  maxTokens: z.number().int().positive().default(8192).describe("Max output tokens per call."),
  ...anthropicModelSettingsShape,
  /**
   * Soft cap on per-batch input tokens. See `workersAiProviderSchema`
   * for the rationale; the field is provider-agnostic and lives on
   * both branches of the discriminated union.
   */
  batchInputTokenBudget: z
    .number()
    .int()
    .positive()
    .default(4000)
    .describe("Soft cap on per-batch input tokens. See the Workers AI provider's identical field for the rationale."),
  maxPromptTokens: maxPromptTokensSchema,
  prices: pricesSchema,
});

const providerSchema = z.discriminatedUnion("kind", [workersAiProviderSchema, anthropicProviderSchema]);

const matchInflectionsSchema = z
  .boolean()
  .optional()
  .describe(
    'Let any letters follow a glossary term or its inflected forms when deciding whether a batch uses it, so "Access" also matches "Accessibility", whatever an entry\'s `inflections` flag says. Mainly for non-English sources, whose words change endings (German "Rechenzentrums"). Default false: the term must end at a word boundary.',
  );

const lowercase = (value: string) => value === value.toLowerCase();

const inflectionRulesSchema = z
  .record(
    z.string().regex(/^[a-z]{2,3}$/, 'must be a lowercase language code such as "en" or "es"'),
    z
      .object({
        suffixes: z.array(z.tuple([z.string().refine(lowercase, "must be lowercase"), z.string().min(1)])).optional(),
        words: z
          .array(
            z
              .array(
                z
                  .string()
                  .regex(/^[\p{L}\p{M}]+$/u, "must be a single word")
                  .refine(lowercase, "must be lowercase"),
              )
              .min(2, "must list at least two forms"),
          )
          .optional(),
      })
      .strict(),
  )
  .optional()
  .describe(
    'Inflection rules by source language, for glossary entries with `inflections: true`. `suffixes` are [ending, replacement] pairs and `words` are groups of forms of one word: `{ es: { suffixes: [["", "s"], ["z", "ces"]] }, en: { words: [["child", "children"]] } }`. Each array a language sets replaces its built-in one; English is built in as `{ suffixes: [["", "s"], ["", "es"], ["y", "ies"]] }`, and `en: { suffixes: [] }` turns that off.',
  );

// `satisfies` fails to compile when core adds a flag this schema doesn't list yet.
const glossaryEntryFlagsShape = {
  ignoreCase: z.boolean().optional(),
  inflections: z.boolean().optional(),
  warnOnly: z.boolean().optional(),
} satisfies Record<(typeof GLOSSARY_ENTRY_FLAGS)[number], z.ZodOptional<z.ZodBoolean>>;

const glossaryFileSchema = z
  .object({
    file: z
      .string()
      .min(1)
      .describe(
        "Path template for per-locale glossary files. Use `{locale}` as the placeholder. Example: './i18n/glossary/{locale}.yaml'.",
      ),
    inline: z.never().optional(),
    http: z.never().optional(),
    r2: z.never().optional(),
    bundle: z.never().optional(),
    matchInflections: matchInflectionsSchema,
    inflectionRules: inflectionRulesSchema,
  })
  .strict();

const glossaryInlineSchema = z
  .object({
    file: z.never().optional(),
    inline: z.record(
      z.string(),
      z.object({
        version: z.string().optional(),
        doNotTranslate: z.array(z.union([z.string(), z.object({ term: z.string(), ...glossaryEntryFlagsShape }).strict()])).optional(),
        preferredTranslations: z
          .record(
            z.string(),
            z.union([
              z.string(),
              z.object({ translation: z.union([z.string(), z.tuple([z.string()], z.string())]), ...glossaryEntryFlagsShape }).strict(),
            ]),
          )
          .optional(),
        notes: z.string().optional(),
      }),
    ),
    http: z.never().optional(),
    r2: z.never().optional(),
    bundle: z.never().optional(),
    matchInflections: matchInflectionsSchema,
    inflectionRules: inflectionRulesSchema,
  })
  .strict();

const glossaryHttpSchema = z
  .object({
    file: z.never().optional(),
    inline: z.never().optional(),
    http: z
      .object({
        url: z.string().min(1).describe("HTTPS URL template returning raw YAML. Use `{locale}` as the placeholder."),
        headers: z.record(z.string(), z.string().min(1)).optional().describe("Optional request headers for private repositories."),
      })
      .strict(),
    r2: z.never().optional(),
    bundle: z.never().optional(),
    matchInflections: matchInflectionsSchema,
    inflectionRules: inflectionRulesSchema,
  })
  .strict();

const glossaryR2Schema = z
  .object({
    file: z.never().optional(),
    inline: z.never().optional(),
    http: z.never().optional(),
    r2: z
      .object({
        accountId: z.string().min(1).describe("Cloudflare account ID owning the glossary bucket."),
        bucket: z.string().min(1).describe("R2 bucket containing glossary YAML files."),
        key: z.string().min(1).describe("R2 object-key template. Use `{locale}` as the placeholder."),
        accessKeyId: z.string().min(1).describe("R2 access key id with read access to the glossary bucket."),
        secretAccessKey: z.string().min(1).describe("R2 secret access key for the glossary bucket."),
        endpoint: z.string().url().optional().describe("Override the default R2 endpoint. Useful for testing."),
      })
      .strict(),
    bundle: z.never().optional(),
    matchInflections: matchInflectionsSchema,
    inflectionRules: inflectionRulesSchema,
  })
  .strict();

const glossaryBundleSchema = z
  .object({
    file: z.never().optional(),
    inline: z.never().optional(),
    http: z.never().optional(),
    r2: z.never().optional(),
    bundle: z
      .object({
        url: z
          .string()
          .min(1)
          .describe(
            'HTTPS URL returning one JSON bundle with every locale: `{ "project", "release", "locales": { "<locale>": <glossary> } }`.',
          ),
        headers: z
          .record(z.string(), z.string().min(1))
          .optional()
          .describe("Optional request headers, such as Cloudflare Access `CF-Access-Client-Id` and `CF-Access-Client-Secret`."),
      })
      .strict(),
    matchInflections: matchInflectionsSchema,
    inflectionRules: inflectionRulesSchema,
  })
  .strict();

const glossarySchema = z
  .union([glossaryFileSchema, glossaryInlineSchema, glossaryHttpSchema, glossaryR2Schema, glossaryBundleSchema])
  .describe("Per-locale glossary source. Configure exactly one of file, inline, http, r2, or bundle.");

const mdxComponentRuleSchema = z
  .object({
    children: z.boolean().optional().describe("Whether Markdown/MDX children inside this component are translatable."),
    props: z.array(z.string()).optional().describe("Static quoted JSX props to translate for this component."),
  })
  .strict();

const mdxRuleFragmentSchema = z
  .object({
    htmlAttributes: z
      .record(z.string(), z.array(z.string()))
      .optional()
      .describe("Lowercase HTML element attributes to translate, keyed by tag name or `*`."),
    components: z
      .record(z.string(), mdxComponentRuleSchema)
      .optional()
      .describe("Custom component translation rules keyed by component name."),
    data: z
      .record(z.string(), z.record(z.string(), z.array(z.string())))
      .optional()
      .describe("Per-glob static MDX data rules: export/variable name -> translatable paths."),
  })
  .strict();

const mdxRecipeEntrySchema = z.union([
  mdxRuleFragmentSchema,
  z
    .object({
      include: z.array(z.string()).optional().describe("Source globs this recipe applies to."),
      exclude: z.array(z.string()).optional().describe("Source globs this recipe skips."),
      use: mdxRuleFragmentSchema.describe("Recipe rule fragment."),
    })
    .strict(),
]);

const mdxOptionsSchema = mdxRuleFragmentSchema
  .extend({
    recipes: z.array(mdxRecipeEntrySchema).default([]).describe("Reusable MDX rule fragments applied before project config."),
  })
  .strict()
  .default({ recipes: [] });

export const polystellaOptionsSchema = z
  .object({
    // Locales: NOT here, derived from Astro's `config.i18n`.

    sourceDir: z.string().default("./content").describe("Project-relative path to the content root the walker scans."),
    include: z
      .array(z.string())
      .default(["**/*.md", "**/*.mdx"])
      .describe("Glob patterns (relative to `sourceDir`) for files the pipeline picks up."),
    exclude: z.array(z.string()).default([]).describe("Glob patterns to skip even when they match `include`."),

    /**
     * Per-format config. Each format has the same shape:
     *   - `keys` (per-glob → key-paths) — translatable scalars,
     *     fed to the translator.
     *   - `urls` (per-glob → key-paths) — URL fields locale-prefixed
     *     at staging.
     *
     * The same path MUST NOT appear in both `keys` and `urls` for a
     * given glob — would double-process. Errors at config-resolve.
     *
     * Markdown: `keys` is frontmatter only (body inline text is
     * automatic); `urls` is frontmatter only (body links are
     * automatic).
     *
     * Example:
     *     markdown: {
     *       keys: { "publications/**": ["title", "metaDescription"] },
     *       urls: { "publications/**": ["heroImage"] },
     *     }
     */
    markdown: z
      .object({
        parser: z
          .enum(["satteri", "remark"])
          .default("satteri")
          .describe('Markdown/MDX parser implementation. Default "satteri"; use "remark" as a legacy compatibility escape hatch.'),
        keys: z
          .record(z.string(), z.array(z.string()))
          .default({})
          .describe("Per-glob → frontmatter keys to translate. Body inline text is automatic."),
        urls: z
          .record(z.string(), z.array(z.string()))
          .default({})
          .describe("Per-glob → frontmatter URL keys that should be locale-prefixed at staging."),
        /**
         * Per-glob → frontmatter keys whose source-language VALUES
         * feed the per-batch DOCUMENT CONTEXT block (title, excerpt,
         * ...). Untranslated themselves — sits in the system prompt
         * as topical framing so terminology stays consistent across
         * batches when a long document is split. May overlap with
         * `keys` (typical for `title`/`excerpt` — translate AND
         * frame). Default `{}` = no doc-context block (opt-in).
         *
         * NOT included in the cache-key hash: changing `contextKeys`
         * does not bust the cache. Existing cached translations
         * reuse their original context (or no context) until natural
         * body-edit turnover re-translates them. See
         * ARCHITECTURE.md#translation-batching for the rationale.
         */
        contextKeys: z
          .record(z.string(), z.array(z.string()))
          .default({})
          .describe(
            "Per-glob → frontmatter keys whose source-language values feed the per-batch document-context block. Untranslated. NOT in the cache-key hash.",
          ),
        mdx: mdxOptionsSchema.describe("MDX-specific JSX, recipe, and static-data extraction rules."),
      })
      .strict()
      .default({ parser: "satteri", keys: {}, urls: {}, contextKeys: {}, mdx: { recipes: [] } })
      .describe("Markdown / MDX adapter configuration."),

    toml: z
      .object({
        keys: z.record(z.string(), z.array(z.string())).default({}).describe("Per-glob → dotted key-paths to translate."),
        urls: z
          .record(z.string(), z.array(z.string()))
          .default({})
          .describe("Per-glob → dotted key-paths of URL fields that should be locale-prefixed."),
      })
      .strict()
      .default({ keys: {}, urls: {} })
      .describe("TOML adapter configuration."),

    json: z
      .object({
        keys: z.record(z.string(), z.array(z.string())).default({}).describe("Per-glob → dotted key-paths to translate."),
        urls: z
          .record(z.string(), z.array(z.string()))
          .default({})
          .describe("Per-glob → dotted key-paths of URL fields that should be locale-prefixed."),
      })
      .strict()
      .default({ keys: {}, urls: {} })
      .describe("JSON adapter configuration."),

    yaml: z
      .object({
        keys: z.record(z.string(), z.array(z.string())).default({}).describe("Per-glob → dotted key-paths to translate."),
        urls: z
          .record(z.string(), z.array(z.string()))
          .default({})
          .describe("Per-glob → dotted key-paths of URL fields that should be locale-prefixed."),
      })
      .strict()
      .default({ keys: {}, urls: {} })
      .describe("YAML adapter configuration."),

    /**
     * Internal URL paths the link rewriter leaves unprefixed. Globs
     * match against the path (after splitting query/fragment).
     * External URLs and anchor-only URLs bail out before this list.
     *
     * Example: `noPrefixUrls: ["/api-docs", "/api-docs/**", "/legal/*"]`
     */
    noPrefixUrls: z
      .array(z.string())
      .default([])
      .describe("Internal URL paths the link rewriter leaves unprefixed. Picomatch globs match against the path portion."),

    localeTags: z
      .record(z.string(), z.string().min(1))
      .default({})
      .describe(
        "Site locale code → BCP 47 tag for codes Intl would misread (e.g. `{ jp: 'ja', 'es-la': 'es-419' }`). Drives plural rules, number/date formatting and the language named in translation prompts. Unmapped codes are used as-is.",
      ),

    /**
     * Source pages to inject locale-prefixed shims for. Each entry
     * is `string` or `{ source, imports }` where `imports` are extra
     * modules (typically CSS) the shim should pull in.
     *
     * `imports` exists because Astro's per-route `<link
     * rel="stylesheet">` injection only follows direct first-degree
     * imports of the route's own module. A shim that renders a
     * source page via `<SourcePage />` won't pull in the source's
     * transitive CSS unless the shim itself imports it. Combined
     * with the top-level `routesImports` default, this makes CSS
     * first-degree and triggers Astro's link emission.
     */
    routes: z
      .array(
        z.union([
          z.string(),
          z
            .object({
              source: z.string(),
              imports: z.array(z.string()).optional(),
            })
            .strict(),
        ]),
      )
      .default([])
      .transform((arr) =>
        arr.map((entry) =>
          typeof entry === "string" ? { source: entry, imports: [] as string[] } : { source: entry.source, imports: entry.imports ?? [] },
        ),
      )
      .describe(
        "Source pages to inject locale-prefixed shims for. Each entry is a `string` or `{ source, imports }`; `imports` are extra modules (typically CSS) threaded into the shim's frontmatter.",
      ),
    /**
     * Imports threaded into EVERY shim's frontmatter, in addition to
     * any per-route `imports`. Use this for CSS (or any other module)
     * that's needed across the entire shim-routed surface — typically
     * a single global stylesheet.
     */
    routesImports: z
      .array(z.string())
      .default([])
      .describe(
        "Imports threaded into every shim's frontmatter, in addition to per-route `imports`. Typically a single global stylesheet.",
      ),
    noTranslateBehavior: z
      .enum(["fallback", "404"])
      .default("fallback")
      .describe("Per-entry `noTranslate: true` policy. `fallback` returns source content tagged as default-locale; `404` drops the entry."),
    rewriteInternalLinks: z
      .boolean()
      .default(true)
      .describe("Whether to locale-prefix internal links during staging. Disable to leave links untouched (rare)."),

    r2: r2OptionsSchema.optional().describe("Cloudflare R2 cache configuration. Omit to run without caching."),
    provider: providerSchema.optional().describe("AI translator provider. Omit for dry-run / parse-only workflows."),
    glossary: glossarySchema
      .optional()
      .describe("Per-locale glossary source. Configure exactly one of `file`, `inline`, `http`, `r2`, or `bundle`."),
    overridesDir: z
      .string()
      .default("./i18n/overrides")
      .describe(
        "Project-relative directory where hand-translated overrides live. Drop files at `<overridesDir>/<locale>/<mirrored-source-path>`.",
      ),

    /**
     * Optional site-/domain-specific guidance appended to the generic
     * "You are a professional translator." opener of every system
     * prompt.
     */
    prompt: z
      .object({
        context: z
          .string()
          .optional()
          .describe("Site-/domain-specific guidance appended to the default 'You are a professional translator.' opener."),
      })
      .default({})
      .describe("Prompt-tuning hooks for the translator."),

    /**
     * `debug.previewDir`, when set, writes a copy of each translated
     * file under `<previewDir>/<locale>/<sourceRelativePath>` for
     * inspection. Ephemeral.
     */
    debug: z
      .object({
        previewDir: z
          .string()
          .optional()
          .describe(
            "When set, writes a copy of each translated file under `<previewDir>/<locale>/<source>` for human inspection. Ephemeral.",
          ),
      })
      .default({})
      .describe("Debug-only knobs. None of these affect production builds."),

    fallback: z
      .enum(["default-locale", "skip"])
      .default("default-locale")
      .describe("Cross-locale miss policy for entries without `noTranslate`. `default-locale` returns source as fallback; `skip` 404s."),
    concurrency: z.number().int().positive().default(4).describe("Max parallel (file, locale) pair workers."),
    /**
     * Retry attempts on transient translator failures (malformed
     * model responses, provider throws). Each retry re-issues the
     * same prompt; sampling variance is what makes attempt N+1
     * succeed. `0` disables retries; default 2 = up to 3 attempts.
     * Network-layer retries (5xx, ECONNRESET) live below the HTTP
     * client and are out of scope here.
     */
    maxRetries: z
      .number()
      .int()
      .min(0)
      .default(2)
      .describe("Retry attempts on transient translator failures. `0` disables retries; default 2 allows up to 3 attempts."),
    dryRun: z
      .boolean()
      .default(false)
      .describe("Skip provider calls and R2 writes; just log planned work. Same effect as the CLI `--dry-run` flag."),
    runOn: z
      .array(z.enum(["build", "dev"]))
      .default(["build"])
      .describe("Astro commands the translation pipeline runs under. Default `['build']` skips `astro dev`."),
    // `auto` and `"standalone"` are equivalent today. `"starlight"`
    // is rejected at parse time — planned for a later milestone.
    mode: z
      .enum(["auto", "standalone", "starlight"])
      .default("auto")
      .superRefine((value, ctx) => {
        if (value === "starlight") {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'mode: "starlight" is not yet supported. Use "standalone" or omit `mode` for the default "auto".',
          });
        }
      })
      .describe("Integration mode. `auto` and `standalone` are equivalent today; `starlight` is planned but not yet supported."),
    verbose: z
      .boolean()
      .default(false)
      .describe("Log one line per (file, locale) pair. Off by default; the closing summary and failures still log."),

    /**
     * Auto-register the polystella request middleware. `false`
     * disables auto-registration so you can compose manually via
     * `sequence(...)`. Factory exported as `polystellaMiddleware`.
     */
    middleware: z
      .boolean()
      .default(true)
      .describe(
        "Auto-register the polystella request middleware. `false` disables auto-registration so you can compose manually via `sequence(...)`.",
      ),

    // Read from polystella.config.mjs, not from these options; accepted so a shared config object validates.
    catalog: z
      .object({
        ignoreKeys: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Regex strings matched against whole dotted catalog keys (`"\\\\$schema"`, `"internal\\\\..*"`). Matching entries are never synced, checked or translated, and stay untouched in locale files.',
          ),
        messageSyntax: z
          .enum(["polystella", "icu"])
          .optional()
          .describe(
            'How catalog strings write placeholders. `"polystella"` (default): `{{name}}`, `{{count, plural, ...}}`. `"icu"`: standard ICU MessageFormat, `{name}`, `{count, plural, ...}`.',
          ),
        contextFile: z
          .string()
          .min(1)
          .optional()
          .describe(
            "JSON file of hints for `translate-ui`, keyed like the source catalog, relative to the project root. It must exist. Default: `<defaultLocale>.context.json` beside the source catalog, when present. Never shipped or treated as a locale.",
          ),
      })
      .strict()
      .optional()
      .describe(
        "UI-string catalog options. Read only from `polystella.config.mjs`, by the catalog CLI commands, the drift checks, `Astro.locals.t` and `catalogAstro()`.",
      ),
  })
  .strict();

export type PolyStellaOptions = z.input<typeof polystellaOptionsSchema>;

export type PolyStellaResolvedOptions = z.output<typeof polystellaOptionsSchema> & {
  /** Source/canonical locale, derived from Astro's `config.i18n.defaultLocale`. */
  defaultLocale: string;
  /** Target locales, derived from `config.i18n.locales` minus the default. */
  locales: string[];
};

/**
 * Structural type for the slice of Astro's `i18n` config we read.
 * Decouples the schema from Astro's type surface; tests pass plain
 * objects.
 */
export interface AstroI18nLike {
  defaultLocale: string;
  locales: ReadonlyArray<string | { path: string; codes?: ReadonlyArray<string> }>;
  routing?:
    | "manual"
    | {
        prefixDefaultLocale?: boolean;
        redirectToDefaultLocale?: boolean;
        fallbackType?: string;
      };
}

const RENAMED_GLOSSARY_KEYS = new Map([
  ["pluralRules", 'pluralRules was renamed to inflectionRules: { <language>: { suffixes: [["", "s"]] } }'],
  ["matchCase", "matchCase was replaced by ignoreCase: entries match the exact capitalisation unless ignoreCase is true"],
  ["plurals", "plurals was renamed to inflections"],
]);

/**
 * Parse user options + derive locales from `config.i18n`. Aggregates
 * all errors into a single throw so the operator fixes everything in
 * one pass. Never writes to Astro's config.
 */
export function resolveOptions(raw: unknown, astroI18n: AstroI18nLike | undefined): PolyStellaResolvedOptions {
  const parsed = polystellaOptionsSchema.safeParse(raw);
  const optionIssues = parsed.success
    ? findTemperatureIssues(parsed.data.provider)
    : parsed.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
        const hints =
          issue.code === "unrecognized_keys" && issue.path[0] === "glossary"
            ? issue.keys.flatMap((key) => RENAMED_GLOSSARY_KEYS.get(key) ?? [])
            : [];
        return `  • ${path}: ${[issue.message, ...hints].join("; ")}`;
      });

  // A path in both `keys` and `urls` would be double-processed (AI
  // translates the URL string AND the rewriter prefixes the result).
  // Always a typo — fail loudly.
  const overlapIssues = parsed.success ? findKeysUrlsOverlaps(parsed.data) : [];

  const i18nIssues = validateAstroI18n(astroI18n);

  const localeTagIssues =
    parsed.success && astroI18n !== undefined && i18nIssues.length === 0
      ? checkLocaleTags(astroI18n.locales as string[], parsed.data.localeTags)
      : [];

  // `!parsed.success` and a missing `astroI18n` always add an issue above; listing them narrows both below.
  if (
    !parsed.success ||
    astroI18n === undefined ||
    optionIssues.length > 0 ||
    overlapIssues.length > 0 ||
    i18nIssues.length > 0 ||
    localeTagIssues.length > 0
  ) {
    const sections: string[] = [];
    if (optionIssues.length > 0) {
      sections.push(`Invalid PolyStella options:\n${optionIssues.join("\n")}`);
    }
    if (overlapIssues.length > 0) {
      sections.push(
        `Invalid PolyStella options (a path can't be in both \`keys\` and \`urls\` for the same glob):\n${overlapIssues.join("\n")}`,
      );
    }
    if (i18nIssues.length > 0) {
      sections.push(`Invalid Astro \`i18n\` config (PolyStella derives locales from it):\n${i18nIssues.join("\n")}`);
    }
    if (localeTagIssues.length > 0) {
      const lines = formatLocaleTagIssues(localeTagIssues)
        .split("\n")
        .map((line) => `  • ${line}`);
      sections.push(`Invalid \`localeTags\` (each locale must resolve to a BCP 47 tag Intl recognises):\n${lines.join("\n")}`);
    }
    throw new Error(
      `[polystella] configuration error:\n${sections.join(
        "\n\n",
      )}\n\nSee polystella.config.mjs and astro.config.mjs for the full reference.`,
    );
  }

  // Both checks passed: derive the locale fields and merge.
  const defaultLocale = astroI18n.defaultLocale;
  const locales = (astroI18n.locales as string[]).filter((locale) => locale !== defaultLocale);
  return {
    ...parsed.data,
    defaultLocale,
    locales,
  };
}

/**
 * Cross-check Astro's `i18n` block. Returns bullet-prefixed error
 * lines for `resolveOptions` to aggregate. Empty = acceptable.
 */
function validateAstroI18n(i18n: AstroI18nLike | undefined): string[] {
  if (i18n === undefined) {
    return [
      `  • Astro's \`i18n\` config is missing. Add a block like the
    following to your astro.config.mjs (adjust locales as needed):

        i18n: {
          defaultLocale: "en-US",
          locales: ["en-US", "pt-BR", "ja-JP"],
          routing: { prefixDefaultLocale: false },
        }`,
    ];
  }

  const issues: string[] = [];

  if (typeof i18n.defaultLocale !== "string" || i18n.defaultLocale.length === 0) {
    issues.push("  • `i18n.defaultLocale` is required and must be a non-empty string.");
  }

  if (!Array.isArray(i18n.locales) || i18n.locales.length === 0) {
    issues.push("  • `i18n.locales` is required and must declare at least one locale.");
  } else {
    const objectForms = i18n.locales.filter((entry): entry is { path: string } => typeof entry === "object" && entry !== null);
    if (objectForms.length > 0) {
      const paths = objectForms.map((e) => e.path).join(", ");
      issues.push(
        `  • \`i18n.locales\` contains object-form entries (${paths}). PolyStella only supports plain string locales today; rewrite them as plain strings (e.g. "pt-BR").`,
      );
    }
    const stringLocales = i18n.locales.filter((entry): entry is string => typeof entry === "string");
    if (typeof i18n.defaultLocale === "string" && i18n.defaultLocale.length > 0 && !stringLocales.includes(i18n.defaultLocale)) {
      issues.push(
        `  • \`i18n.locales\` must include \`defaultLocale\` ("${i18n.defaultLocale}"). Astro's contract is that the default is one of the listed locales; add it.`,
      );
    }
    const dupes = stringLocales.filter((locale, i) => stringLocales.indexOf(locale) !== i);
    if (dupes.length > 0) {
      issues.push(`  • \`i18n.locales\` contains duplicates: ${[...new Set(dupes)].join(", ")}.`);
    }
  }

  if (i18n.routing === "manual") {
    issues.push(
      '  • `i18n.routing: "manual"` is not supported (PolyStella relies on Astro\'s built-in locale-prefix routing). Use `routing: { prefixDefaultLocale: false }` or omit `routing` entirely.',
    );
  }

  return issues;
}

/** A temperature the configured models reject, caught before any translation. */
function findTemperatureIssues(provider: z.output<typeof polystellaOptionsSchema>["provider"]): string[] {
  if (provider?.temperature === undefined) return [];
  const models = typeof provider.model === "string" ? { default: provider.model } : provider.model;
  return Object.entries(models)
    .filter(([, modelId]) => !modelAcceptsTemperature(modelId))
    .map(
      ([locale, modelId]) =>
        `  • provider.temperature: model "${modelId}" (${locale === "default" ? "default" : `locale ${locale}`}) does not accept a temperature; remove temperature or choose another model`,
    );
}

/**
 * Per-format check: any glob whose `keys[glob]` and `urls[glob]`
 * lists intersect. Each format reports independently.
 */
function findKeysUrlsOverlaps(opts: z.output<typeof polystellaOptionsSchema>): string[] {
  const issues: string[] = [];
  const formats: Array<{ name: string; keys: Record<string, string[]>; urls: Record<string, string[]> }> = [
    { name: "markdown", keys: opts.markdown.keys, urls: opts.markdown.urls },
    { name: "toml", keys: opts.toml.keys, urls: opts.toml.urls },
    { name: "json", keys: opts.json.keys, urls: opts.json.urls },
    { name: "yaml", keys: opts.yaml.keys, urls: opts.yaml.urls },
  ];
  for (const format of formats) {
    for (const glob of Object.keys(format.keys)) {
      const keysList = format.keys[glob] ?? [];
      const urlsList = format.urls[glob] ?? [];
      if (keysList.length === 0 || urlsList.length === 0) continue;
      const overlap = keysList.filter((k) => urlsList.includes(k));
      if (overlap.length > 0) {
        issues.push(
          `  • ${format.name}: glob "${glob}" lists ${overlap.map((k) => `"${k}"`).join(", ")} in both \`keys\` and \`urls\`. Pick one — translatable scalars and URL fields are mutually exclusive.`,
        );
      }
    }
  }
  return issues;
}
