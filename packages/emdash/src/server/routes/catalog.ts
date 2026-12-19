import { emptyTokenUsage } from "@cloudflare/polystella-core";
import type { CatalogSource, IgnoreKey, MessageSyntax } from "@cloudflare/polystella-core/catalog";
import {
  DEFAULT_UI_STRING_BATCH_SIZE,
  formatTokenValidationIssue,
  translateCatalogEntries,
  validateMessage,
  validateMessageTranslation,
} from "@cloudflare/polystella-core/catalog/translate";
import { PluginRouteError, type LogAccess, type PluginRoute, type SettingsAccess, type StorageCollection } from "emdash";

import {
  applyCatalogOverrides,
  catalogGroupTitles,
  catalogOverrideId,
  catalogOverrideState,
  listOverrides,
  overrideCharacterLimit,
  parseOverride,
  serializeCatalog,
  usableOverrides,
  type CatalogOverride,
  type FlatPolystellaEmdashOptions,
} from "../../catalog.js";
import {
  MAX_CATALOG_KEYS,
  type CatalogClearSyncedResponse,
  type CatalogEntryView,
  type CatalogExportResponse,
  type CatalogGenerationResponse,
  type CatalogOverrideMutationResponse,
  type CatalogRuntimeMutationResponse,
  type CatalogViewResponse,
  type RuntimeOverridesResponse,
  type TranslationUsage,
} from "../../contracts.js";
import { invalidateRuntimeOverrides } from "../../runtime-cache.js";
import { runtimeOverrideSettingKey } from "../../settings.js";
import { providerCallListener } from "../events.js";
import { catalogMessageSyntax, localeTag, targetLocales, type PolystellaEmdashOptions } from "../options.js";
import { runtimeLocaleEnabled, runtimeLocales } from "../settings-storage.js";
import { catalogSegmentLabel, createTranslationDebugCollector, type TranslationDebugCollector } from "./debug-collector.js";
import { throwTranslationFailure, translationFailureMessage } from "./failures.js";
import type { PluginRouteDependencies } from "./provider.js";
import type { TranslateEntryHelpers } from "./translate-entry.js";
import { readBoolean, readNullableStringRecord, readRecord, readString, readStringArray } from "./validators.js";

const MAX_CATALOG_SOURCE_CHARACTERS = 30_000;

/** What the catalog routes share with the other plugin routes, bound to their options and dependencies. */
export interface CatalogRouteHelpers extends Pick<TranslateEntryHelpers, "configuredTargetLocale"> {
  ignoreKey: IgnoreKey | undefined;
  localeTags(): Record<string, string>;
  preferredCatalogLocale(): string;
  translationSettings(
    locale: string,
    settings: SettingsAccess,
    log: LogAccess,
  ): Promise<
    Awaited<ReturnType<TranslateEntryHelpers["translationSettings"]>> & {
      debugEnabled: boolean;
      maxTokens: number;
      requestInput: Readonly<Record<string, unknown>> | null;
    }
  >;
}

/** The admin's catalog routes: view, generate, overrides, runtime switch and export. */
export function createCatalogRoutes(
  inputOptions: PolystellaEmdashOptions,
  options: FlatPolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  helpers: CatalogRouteHelpers,
): Record<string, PluginRoute> {
  const { ignoreKey } = helpers;
  const messageSyntax = catalogMessageSyntax(inputOptions);

  return {
    catalog: {
      permission: "plugins:manage",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const query = readRecord(ctx.input, "query");
        const locale = query.locale === undefined ? helpers.preferredCatalogLocale() : readString(query.locale, "locale");
        const view = await catalogView(
          options,
          helpers,
          ctx.settings,
          overrideStorage(ctx.storage),
          locale,
          inputOptions.catalogs.locales[inputOptions.catalogs.defaultLocale]?.dictionary,
          ignoreKey,
        );
        return { ...view, localeTags: helpers.localeTags() } satisfies CatalogViewResponse;
      },
    },
    "catalog/generate": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const locale = helpers.configuredTargetLocale(readString(input.locale, "locale"));
        const keys = [...new Set(readStringArray(input.keys, "keys", false))];
        if (keys.length > MAX_CATALOG_KEYS) throw PluginRouteError.badRequest(`keys cannot contain more than ${MAX_CATALOG_KEYS} values`);
        const source = options.catalogs.locales[options.catalogs.defaultLocale]?.dictionary;
        if (source === undefined) throw PluginRouteError.internal("default locale dictionary is unavailable");
        const entries = keys.map((key) => {
          if (!Object.hasOwn(source, key) || source[key] === "") throw PluginRouteError.badRequest(`key "${key}" has no source value`);
          return { key, source: source[key] ?? "" };
        });
        if (entries.reduce((total, entry) => total + entry.source.length, 0) > MAX_CATALOG_SOURCE_CHARACTERS) {
          throw PluginRouteError.badRequest(`source values cannot exceed ${MAX_CATALOG_SOURCE_CHARACTERS} characters in total`);
        }
        let debug: TranslationDebugCollector | undefined;
        try {
          const settings = await helpers.translationSettings(locale, ctx.settings, ctx.log);
          if (settings.debugEnabled) {
            debug = createTranslationDebugCollector({
              operation: "catalog",
              provider: options.provider.kind,
              model: settings.translator.modelId,
              requestInput: settings.requestInput,
              maxOutputTokens: settings.maxTokens,
              maxSegmentsPerBatch: DEFAULT_UI_STRING_BATCH_SIZE,
              sourceLocale: options.catalogs.defaultLocale,
              targetLocale: locale,
              price: settings.price,
              labelSegment: (id) => catalogSegmentLabel(id, entries),
            });
          }
          const usage: TranslationUsage = emptyTokenUsage();
          const result = await translateCatalogEntries({
            entries,
            translator: settings.translator,
            glossary: settings.glossary,
            matchInflections: settings.matchInflections,
            inflectionRules: settings.inflectionRules,
            sourceLocale: localeTag(options, options.catalogs.defaultLocale),
            targetLocale: localeTag(options, locale),
            maxRetries: 2,
            messageSyntax,
            ...(settings.promptInstruction === undefined ? {} : { context: settings.promptInstruction }),
            onBatchAttempt: providerCallListener(ctx.log, { surface: "catalog", locale, price: settings.price, usage }, debug?.record),
            ...(debug === undefined ? {} : { onRetry: ({ error }) => debug?.markLastAttemptError(error) }),
            signal: ctx.request.signal,
          });
          for (const [key, outcome] of result.outcomes ?? []) {
            if (outcome.status !== "translated" || outcome.warnings === undefined) continue;
            const message = `[polystella-emdash] ${locale} catalog key "${key}" kept with glossary warnings: ${outcome.warnings.join("; ")}`;
            ctx.log.warn(message);
            const segmentIndex = entries.findIndex((entry) => entry.key === key);
            debug?.markValidationIssue(message, segmentIndex === -1 ? [] : [`catalog:${segmentIndex}`]);
          }
          if (debug !== undefined) {
            for (const failure of result.tokenFailures) {
              const { key } = failure;
              const message = formatTokenValidationIssue(failure);
              const segmentIndex = entries.findIndex((entry) => entry.key === key);
              debug.markValidationIssue(message, segmentIndex === -1 ? [] : [`catalog:${segmentIndex}`]);
            }
          }
          return {
            translations: Object.fromEntries(result.translations),
            tokenFailures: result.tokenFailures,
            usage,
            ...(debug === undefined ? {} : { debug: debug.finish(result.batchCount) }),
          } satisfies CatalogGenerationResponse;
        } catch (error) {
          if (debug !== undefined) {
            const message = translationFailureMessage(error, ctx.log, "catalog", true, debug.id);
            return {
              translations: null,
              tokenFailures: [],
              error: message,
              debug: debug.finish(undefined, message),
            } satisfies CatalogGenerationResponse;
          }
          throwTranslationFailure(error, ctx.log, "catalog");
        }
      },
    },
    "catalog/overrides": {
      permission: "plugins:manage",
      methods: ["PUT"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const locale = helpers.configuredTargetLocale(readString(input.locale, "locale"));
        const values = Object.entries(readNullableStringRecord(input.overrides, "overrides"));
        if (values.length !== 1) throw PluginRouteError.badRequest("overrides must contain exactly one key");
        if (input.expected !== null && typeof input.expected !== "string") {
          throw PluginRouteError.badRequest("expected must be the override value you last loaded, or null");
        }
        const expected = input.expected;
        const catalog = options.catalogs.locales[locale];
        const source = options.catalogs.locales[options.catalogs.defaultLocale]?.dictionary;
        if (catalog === undefined || source === undefined) throw PluginRouteError.internal("catalog configuration is unavailable");
        const now = dependencies.now().toISOString();
        const updatedBy = ctx.user?.id ?? "api-token";
        const storage = overrideStorage(ctx.storage);
        const [key, value] = values[0] ?? [];
        if (key === undefined || value === undefined) throw PluginRouteError.badRequest("override is missing");
        if (value !== null && !Object.hasOwn(source, key) && !Object.hasOwn(catalog.dictionary, key)) {
          throw PluginRouteError.badRequest(`unknown catalog key "${key}"`);
        }
        const id = catalogOverrideId(locale, key);
        if (value !== null) {
          const maxCharacters = overrideCharacterLimit(source, catalog.dictionary);
          if (value.length > maxCharacters) {
            throw PluginRouteError.badRequest(`override cannot exceed ${maxCharacters} characters`);
          }
          const problem = overrideMessageProblem(key, source[key], value, localeTag(options, locale), messageSyntax);
          if (problem !== undefined) throw PluginRouteError.badRequest(`override is not a valid message: ${problem}`);
        }
        const stored = await storage.getVersioned(id);
        const current = stored === null ? undefined : parseOverride(stored.value);
        // Unusable rows are hidden from the catalog view, so the editor saw them as "no override".
        const visibleValue = current === undefined ? null : (usableOverrides(options, locale, [current])[0]?.value ?? null);
        if (visibleValue !== expected) throw overrideConflict(key);
        if (value !== null) {
          const override = { locale, key, value, updatedAt: now, updatedBy } satisfies CatalogOverride;
          if (!(await storage.compareAndSet(id, stored?.revision ?? null, override)).applied) throw overrideConflict(key);
        } else if (stored !== null && !(await storage.compareAndDelete(id, stored.revision)).applied) {
          throw overrideConflict(key);
        }
        invalidateRuntimeOverrides(locale);
        return { key } satisfies CatalogOverrideMutationResponse;
      },
    },
    "catalog/clear-synced": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const locale = helpers.configuredTargetLocale(readString(readRecord(ctx.input, "request body").locale, "locale"));
        const catalog = options.catalogs.locales[locale];
        if (catalog === undefined) throw PluginRouteError.internal("catalog configuration is unavailable");
        const storage = overrideStorage(ctx.storage);
        const synced = (await listOverrides(storage, locale)).filter(
          (override) => catalogOverrideState(catalog.dictionary, override) === "synced",
        );
        const cleared: string[] = [];
        const skipped: string[] = [];
        // ponytail: one read + one conditional delete per key; batch if catalogs grow past a few hundred synced keys.
        for (const { key } of synced) {
          const id = catalogOverrideId(locale, key);
          const stored = await storage.getVersioned(id);
          const stillSynced = stored !== null && catalogOverrideState(catalog.dictionary, parseOverride(stored.value)) === "synced";
          const deleted = stillSynced && (await storage.compareAndDelete(id, stored.revision)).applied;
          (deleted ? cleared : skipped).push(key);
        }
        if (cleared.length > 0) invalidateRuntimeOverrides(locale);
        return { locale, cleared, skipped } satisfies CatalogClearSyncedResponse;
      },
    },
    "catalog/runtime": {
      permission: "plugins:manage",
      methods: ["PUT"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const locale = helpers.configuredTargetLocale(readString(input.locale, "locale"));
        const enabled = readBoolean(input.enabled, "enabled");
        if (enabled) await ctx.settings.set(runtimeOverrideSettingKey(locale), true);
        else await ctx.settings.delete(runtimeOverrideSettingKey(locale));
        invalidateRuntimeOverrides(locale);
        return { locale, enabled } satisfies CatalogRuntimeMutationResponse;
      },
    },
    "catalog/export": {
      permission: "plugins:manage",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const locale = helpers.configuredTargetLocale(readString(readRecord(ctx.input, "query").locale, "locale"));
        const catalog = options.catalogs.locales[locale];
        if (catalog === undefined) throw PluginRouteError.internal("catalog configuration is unavailable");
        const overrides = usableOverrides(options, locale, await listOverrides(overrideStorage(ctx.storage), locale));
        return {
          filePath: catalog.filePath,
          filename: catalog.filePath.split("/").at(-1) ?? `${locale}.json`,
          json: serializeCatalog(
            locale,
            catalog.dictionary,
            overrides,
            inputOptions.catalogs.locales[locale]?.dictionary,
            ignoreKey,
            inputOptions.catalogs.locales[inputOptions.catalogs.defaultLocale]?.dictionary,
          ),
        } satisfies CatalogExportResponse;
      },
    },
  };
}

/** The public route the site runtime reads a locale's enabled overrides from. */
export function createRuntimeOverrideRoutes(
  options: FlatPolystellaEmdashOptions,
  helpers: Pick<CatalogRouteHelpers, "configuredTargetLocale">,
): Record<string, PluginRoute> {
  return {
    overrides: {
      public: true,
      cacheControl: "public, max-age=60, stale-while-revalidate=300",
      methods: ["GET"],
      async handler(ctx) {
        const locale = helpers.configuredTargetLocale(readString(readRecord(ctx.input, "query").locale, "locale"));
        if (!(await runtimeLocaleEnabled(ctx.settings, locale))) {
          return { enabled: false, overrides: {} } satisfies RuntimeOverridesResponse;
        }
        const overrides = usableOverrides(options, locale, await listOverrides(overrideStorage(ctx.storage), locale));
        return { enabled: true, overrides: applyCatalogOverrides(locale, {}, overrides) } satisfies RuntimeOverridesResponse;
      },
    },
  };
}

function overrideMessageProblem(
  key: string,
  source: string | undefined,
  value: string,
  tag: string,
  syntax: MessageSyntax,
): string | undefined {
  if (source === undefined || source.length === 0) {
    const problems = validateMessage(value, tag, syntax);
    return problems.length === 0 ? undefined : problems.join("; ");
  }
  const issue = validateMessageTranslation(key, source, value, tag, syntax);
  return issue === null ? undefined : formatTokenValidationIssue(issue);
}

function overrideConflict(key: string): PluginRouteError {
  return PluginRouteError.conflict(`Override for "${key}" changed since you loaded it. Reload the catalog and try again.`);
}

function overrideStorage(storage: Record<string, StorageCollection | undefined>): StorageCollection {
  const collection = storage.catalog_overrides;
  if (collection === undefined) throw PluginRouteError.internal("catalog override storage is unavailable");
  return collection;
}

async function catalogView(
  options: FlatPolystellaEmdashOptions,
  helpers: Pick<CatalogRouteHelpers, "configuredTargetLocale">,
  settings: SettingsAccess,
  storage: StorageCollection,
  locale: string,
  source?: CatalogSource | undefined,
  ignoreKey?: IgnoreKey | undefined,
): Promise<Omit<CatalogViewResponse, "localeTags">> {
  const catalog = options.catalogs.locales[helpers.configuredTargetLocale(locale)];
  const flatSource = options.catalogs.locales[options.catalogs.defaultLocale]?.dictionary;
  if (catalog === undefined || flatSource === undefined || source === undefined)
    throw PluginRouteError.internal("catalog configuration is unavailable");
  const [storedOverrides, enabledLocales] = await Promise.all([listOverrides(storage, locale), runtimeLocales(options, settings)]);
  const overrides = usableOverrides(options, locale, storedOverrides);
  const overrideByKey = new Map(overrides.map((override) => [override.key, override]));
  const keys = [...new Set([...Object.keys(flatSource), ...Object.keys(catalog.dictionary), ...overrideByKey.keys()])].sort();
  const entries: CatalogEntryView[] = keys.map((key) => {
    const override = overrideByKey.get(key);
    return {
      key,
      source: Object.hasOwn(flatSource, key) ? (flatSource[key] ?? null) : null,
      deployed: Object.hasOwn(catalog.dictionary, key) ? (catalog.dictionary[key] ?? null) : null,
      override: override?.value ?? null,
      state: override === undefined ? null : catalogOverrideState(catalog.dictionary, override),
    };
  });
  return {
    defaultLocale: options.catalogs.defaultLocale,
    locale,
    locales: targetLocales(options)
      .map((code) => {
        const value = options.catalogs.locales[code];
        if (value === undefined) throw PluginRouteError.internal(`catalog for ${code} is unavailable`);
        return { locale: code, filePath: value.filePath, runtimeEnabled: enabledLocales.includes(code) };
      })
      .sort((left, right) => left.locale.localeCompare(right.locale)),
    groups: catalogGroupTitles(source, ignoreKey),
    entries,
    messageSyntax: catalogMessageSyntax(options),
  };
}
