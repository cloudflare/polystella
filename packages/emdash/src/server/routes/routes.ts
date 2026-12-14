import {
  emptyTokenUsage,
  translateSegments,
  type Glossary,
  type GlossaryPluralRules,
  type ModelPrice,
  type Segment,
  type Translator,
} from "@cloudflare/polystella-core";
import type { CatalogSource, IgnoreKey, MessageSyntax } from "@cloudflare/polystella-core/catalog";
import { workersAIRequestParams } from "@cloudflare/polystella-core/providers/workers-ai";
import {
  DEFAULT_UI_STRING_BATCH_SIZE,
  formatTokenValidationIssue,
  translateCatalogEntries,
  validateMessage,
  validateMessageTranslation,
} from "@cloudflare/polystella-core/catalog/translate";
import {
  getI18nConfig,
  invalidateObjectCache,
  pluginResponse,
  PluginRouteError,
  type CollectionSchemaInfo,
  type LogAccess,
  type PluginContentItem,
  type PluginRoute,
  type RouteContext,
  type SettingsAccess,
  type StorageCollection,
} from "emdash";

import {
  applyCatalogOverrides,
  catalogGroupTitles,
  catalogOverrideId,
  catalogOverrideState,
  flattenEmdashCatalogs,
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
  MAX_CONTENT_FIELDS,
  isSeoField,
  MAX_SANDBOX_CHARACTERS,
  MAX_JOB_INSTRUCTION_CHARACTERS,
  MAX_MAX_TOKENS,
  MIN_MAX_TOKENS,
  type AiTranslationStatus,
  type BatchJobSettings,
  type CatalogClearSyncedResponse,
  type ModelReasoningResponse,
  type CatalogEntryView,
  type CatalogExportResponse,
  type CatalogGenerationResponse,
  type CatalogOverrideMutationResponse,
  type CatalogRuntimeMutationResponse,
  type CatalogViewResponse,
  type CollectionPolicy,
  type CollectionPolicyResponse,
  mergePickedBlocks,
  type RuntimeOverridesResponse,
  type TranslateContentCheckResponse,
  type TranslateContentResponse,
  type TranslationSandboxResponse,
  type TranslationUsage,
} from "../../contracts.js";
import { createOpenApiDocument } from "../../openapi.js";
import { invalidateRuntimeOverrides } from "../../runtime-cache.js";
import { readBatchJob } from "../batch.js";
import {
  AI_TRANSLATIONS_CACHE_NAMESPACE,
  AI_TRANSLATION_PENDING_COLLECTION,
  AI_TRANSLATIONS_COLLECTION,
  changedFields,
  hashFields,
  mergedFieldHashes,
  readFieldHashes,
  type AiTranslationRecord,
  readPendingAiTranslation,
  type PendingAiTranslation,
} from "../../ai-translations.js";
import { resolveGlossary, resolveInstructions, runtimeOverrideSettingKey } from "../../settings.js";
import type { PolystellaEmdashOptions } from "../options.js";
import { catalogIgnoreKey, catalogMessageSyntax, localeTag, targetLocales } from "../options.js";
import { modelPrice, reasoningCapability, type ReasoningCapability } from "../reasoning.js";
import {
  collectionPolicies,
  collectionSettings,
  defaultMaxTokens,
  effectiveModelChoice,
  enabledCollectionPolicy,
  isMaxTokens,
  readCollectionPolicies,
  readRevision,
  runtimeLocaleEnabled,
  runtimeLocales,
  saveCollectionPolicies,
  saveTranslationSettings,
  storedTranslationSettings,
  translationSettingsView,
  MAX_GLOSSARY_CHARACTERS,
  MAX_INSTRUCTION_CHARACTERS,
} from "../settings-storage.js";
import {
  applyContentTranslations,
  contentBlocks,
  misalignedBlockFields,
  pickedValues,
  ContentTooLargeError,
  ContentTranslationInputError,
  planContentTranslation,
  samePageLinksNotice,
  translateContentPart,
  unlistedBlocksNotice,
  type ContentPlan,
  type ContentPlanOptions,
} from "../translate-content.js";
import {
  catalogSegmentLabel,
  contentSegmentLabel,
  createTranslationDebugCollector,
  type TranslationDebugCollector,
} from "./debug-collector.js";
import { providerCallListener } from "../events.js";
import { SOURCE_CHANGED, throwTranslationFailure, translationFailureMessage } from "./failures.js";
import { createAgentRoutes } from "./agent.js";
import { batchStorage } from "./batch-results.js";
import { createBatchJobRoutes, type BatchJobHelpers } from "./batch-jobs.js";
import { createTranslator, translatorParams, type ContentWriteRuntime, type PluginRouteDependencies } from "./provider.js";
import { executeTranslateEntry, parseTranslateEntryRequest, prepareTranslateEntry, type TranslateEntryHelpers } from "./translate-entry.js";
import {
  isRecord,
  readBoolean,
  readLocale,
  readNullableStringRecord,
  readRecord,
  readString,
  readStringArray,
  readText,
} from "./validators.js";

export type { ContentWriteRuntime, PluginRouteDependencies };

const MAX_CATALOG_SOURCE_CHARACTERS = 30_000;
const ADMIN_ROLE = 50;
const TRANSLATABLE_FIELD_TYPES = new Set(["string", "text", "portableText", "blocks"]);
const TRANSLATABLE_SUBFIELD_TYPES = new Set(["string", "text", "image"]);

const defaultDependencies: PluginRouteDependencies = {
  async getEnv() {
    return (await import("virtual:emdash/env")).env ?? process.env;
  },
  now: () => new Date(),
};

export function createPluginRoutes(
  inputOptions: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies = defaultDependencies,
): Record<string, PluginRoute> {
  const ignoreKey = catalogIgnoreKey(inputOptions);
  const options = flattenEmdashCatalogs(inputOptions, ignoreKey);
  const messageSyntax = catalogMessageSyntax(inputOptions);
  const sourceContentLocale = () => contentLocale(options.catalogs.defaultLocale, dependencies);
  // Read per request: EmDash may set up its i18n config after the routes are created.
  const localeTags = () => adminLocaleTags(options, dependencies);
  const translateEntryHelpers: TranslateEntryHelpers = {
    configuredTargetLocale: (locale) => configuredTargetLocale(options, locale),
    catalogLocale: (locale) => catalogLocale(options, locale, dependencies),
    contentLocale: (locale) => contentLocale(locale, dependencies),
    sameContentLocale: (left, right) => sameContentLocale(left, right, dependencies),
    collectionSchema,
    isTranslatableField,
    repeaterSubFields,
    blocksFieldSlugs,
    savedEntryData: (ctx, collection, item) => savedEntryData(contentAccess(ctx), collection, item),
    translationSettings: (locale, settings, log) => translationSettings(options, locale, settings, log, dependencies),
  };
  const batchJobHelpers: BatchJobHelpers = {
    ...translateEntryHelpers,
    localeTags,
    sourceContentLocale,
    preferredCatalogLocale: () => preferredCatalogLocale(options),
    contentAccess,
    loadTranslationSource: (ctx, collection, entryId, targetLocale, fields) =>
      loadTranslationSource(ctx, options, dependencies, collection, entryId, targetLocale, fields),
    readJobSettingsInput: (value, env, log) => readJobSettingsInput(value, options, env, dependencies, log),
    translationSettings: (locale, settings, log, jobSettings) =>
      translationSettings(options, locale, settings, log, dependencies, jobSettings),
    contentNotice,
  };
  const routes: Record<string, PluginRoute> = {
    "settings/collections": {
      permission: "plugins:manage",
      methods: ["GET", "PUT"],
      async handler(ctx) {
        if (ctx.request.method === "GET") return { ...(await collectionSettings(options, ctx.settings)), localeTags: localeTags() };
        const input = readRecord(ctx.input, "request body");
        const revision = readRevision(input.revision);
        await saveCollectionPolicies(ctx.settings, revision, readCollectionPolicies(input.policies));
        return { ...(await collectionSettings(options, ctx.settings)), localeTags: localeTags() };
      },
    },
    "settings/translation": {
      permission: "plugins:manage",
      methods: ["GET", "PUT"],
      async handler(ctx) {
        if (ctx.request.method === "GET") {
          const { glossarySource } = readRecord(ctx.input, "query");
          const sourceLocale = glossarySource === undefined ? null : readLocale(glossarySource, "glossarySource");
          return { ...(await translationSettingsView(options, ctx.settings, sourceLocale)), localeTags: localeTags() };
        }
        const env = await dependencies.getEnv();
        await saveTranslationSettings(options, ctx.settings, readRecord(ctx.input, "request body"), async (model, effort, label) => {
          const capability = await readReasoningCapability(options, env, model, dependencies, ctx.log);
          if (capability?.has(effort) !== true) throw PluginRouteError.badRequest(`${label} is not a thinking effort ${model} accepts`);
        });
        return { ...(await translationSettingsView(options, ctx.settings)), localeTags: localeTags() };
      },
    },
    policy: {
      permission: "content:edit_any",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const collection = readString(readRecord(ctx.input, "query").collection, "collection");
        const policies = await collectionPolicies(ctx.settings);
        const policy = Object.hasOwn(policies, collection) ? policies[collection] : undefined;
        // So a misspelled slug isn't mistaken for a collection that is switched off.
        if (policy === undefined) await collectionSchema(ctx, collection);
        return {
          enabled: policy !== undefined,
          sourceLocale: policy !== undefined ? contentLocale(options.catalogs.defaultLocale, dependencies) : null,
          targetLocales:
            policy === undefined ? [] : targetLocales(options).map((code) => ({ locale: contentLocale(code, dependencies), code })),
          fields: policy === undefined ? [] : [...policy.fields],
          subFields: policy?.subFields ?? {},
          translateSeoWhenPublished: (await storedTranslationSettings(options, ctx.settings)).translateSeoWhenPublished,
          localeTags: localeTags(),
        } satisfies CollectionPolicyResponse;
      },
    },
    "models/reasoning": {
      permission: "plugins:manage",
      methods: ["GET"],
      async handler(ctx) {
        const model = readString(readRecord(ctx.input, "query").model, "model");
        if (!options.models.allowed.includes(model)) throw PluginRouteError.badRequest("model must be allowed by deployment configuration");
        try {
          const capability = await readReasoningCapability(options, await dependencies.getEnv(), model, dependencies, ctx.log);
          return { efforts: capability === null ? null : [...capability.keys()] } satisfies ModelReasoningResponse;
        } catch (error) {
          if (!(error instanceof PluginRouteError)) throw error;
          return { efforts: null, error: error.message } satisfies ModelReasoningResponse;
        }
      },
    },
    // Called after the admin (or the queue consumer) saves AI-translated content. The server derives locale and model itself.
    "ai-translation": {
      permission: "content:edit_any",
      methods: ["POST"],
      async handler(ctx) {
        const { collection, entryId, item, storage, fields, meta } = await aiTranslationInput(ctx, options, dependencies);
        const data = await savedEntryData(contentAccess(ctx), collection, item);
        const previous = readFieldHashes(recordValue(await storage.get(entryId)).fieldHashes);
        const record: AiTranslationRecord = {
          ...meta,
          fieldHashes: data === null ? null : await mergedFieldHashes(data, fields, previous),
        };
        await storage.put(entryId, record);
        invalidateObjectCache(AI_TRANSLATIONS_CACHE_NAMESPACE);
        return { recorded: true };
      },
    },
    // Sent just before the panel patches the open editor (or `cancel` after a refused patch). A later save that
    // changes one of these fields from its `baseline` confirms it into the AI-translated record.
    "ai-translation/pending": {
      permission: "content:edit_any",
      methods: ["POST"],
      async handler(ctx) {
        const { collection, entryId, item, fields, meta, input } = await aiTranslationInput(ctx, options, dependencies);
        const cancel = input.cancel === undefined ? false : readBoolean(input.cancel, "cancel");
        const pending = ctx.storage[AI_TRANSLATION_PENDING_COLLECTION];
        if (pending === undefined) throw PluginRouteError.internal("pending AI translation storage is unavailable");
        const stored = await pending.getVersioned(entryId);
        const previous = readPendingAiTranslation(stored?.value);
        let next: PendingAiTranslation | null;
        let added: string[] = [];
        if (cancel) {
          const remaining = previous?.fields.filter((field) => !fields.includes(field)) ?? [];
          next = previous === null || remaining.length === 0 ? null : { ...previous, fields: remaining };
        } else {
          const data = await savedEntryData(contentAccess(ctx), collection, item);
          if (data === null) throw PluginRouteError.internal("the saved draft could not be read");
          added = fields.filter((field) => !(previous?.fields.includes(field) ?? false));
          next = {
            ...meta,
            fields: [...(previous?.fields ?? []), ...added],
            baseline: { ...previous?.baseline, ...(await hashFields(data, added)) },
          };
        }
        const result =
          stored === null
            ? next === null
              ? { applied: true }
              : await pending.compareAndSet(entryId, null, next)
            : next === null
              ? await pending.compareAndDelete(entryId, stored.revision)
              : await pending.compareAndSet(entryId, stored.revision, next);
        if (!result.applied) throw PluginRouteError.conflict("Another translation of this entry is being recorded. Try again.");
        // A refused patch cancels only these, so an earlier unsaved translation of the same field stays pending.
        return { recorded: true, added };
      },
    },
    // For the editor panel: whether the entry is flagged, and which AI-written fields were changed since.
    "ai-translation/status": {
      permission: "content:edit_any",
      methods: ["GET"],
      async handler(ctx) {
        const { collection, item, storage, entryId } = await aiTranslationTarget(ctx, readRecord(ctx.input, "query"));
        const value = await storage.get(entryId);
        if (value === null)
          return { aiTranslated: false, aiTranslatedAt: null, model: null, editedFields: null } satisfies AiTranslationStatus;
        const record = recordValue(value);
        const hashes = readFieldHashes(record.fieldHashes);
        const data = hashes === null ? null : await savedEntryData(contentAccess(ctx), collection, item);
        return {
          aiTranslated: true,
          aiTranslatedAt: typeof record.aiTranslatedAt === "string" ? record.aiTranslatedAt : null,
          model: typeof record.model === "string" ? record.model : null,
          editedFields: hashes === null || data === null ? null : await changedFields(data, hashes),
        } satisfies AiTranslationStatus;
      },
    },
    // An editor keeps the flag (the saved text becomes the new baseline) or removes it.
    "ai-translation/review": {
      permission: "content:edit_any",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const action = input.action;
        if (action !== "keep" && action !== "remove") throw PluginRouteError.badRequest("action must be keep or remove");
        const { collection, item, storage, entryId } = await aiTranslationTarget(ctx, input);
        const stored = await storage.getVersioned(entryId);
        if (stored === null) throw PluginRouteError.notFound("entry is not flagged as AI-translated");
        let applied: boolean;
        if (action === "remove") {
          applied = (await storage.compareAndDelete(entryId, stored.revision)).applied;
        } else {
          const record = recordValue(stored.value);
          const fields = Object.keys(readFieldHashes(record.fieldHashes) ?? {});
          const data = await savedEntryData(contentAccess(ctx), collection, item);
          if (data === null) throw PluginRouteError.internal("the saved draft could not be read");
          applied = (await storage.compareAndSet(entryId, stored.revision, { ...record, fieldHashes: await hashFields(data, fields) }))
            .applied;
        }
        if (!applied) throw PluginRouteError.conflict("The AI-translated flag changed meanwhile. Reload and try again.");
        invalidateObjectCache(AI_TRANSLATIONS_CACHE_NAMESPACE);
        return { reviewed: true };
      },
    },
    "translate-content": {
      permission: "content:edit_any",
      methods: ["POST"],
      async handler(ctx) {
        let translationStarted = false;
        let debug: TranslationDebugCollector | undefined;
        try {
          const input = readRecord(ctx.input, "request body");
          const { targetLocale, values, blockKeys, target, planOptions } = await contentTranslationRequest(
            ctx,
            options,
            dependencies,
            input,
          );
          const plan = await planContentTranslation(planOptions);

          // Model and token choices are an administrator's, as in Translation settings.
          if (input.settings !== undefined && input.settings !== null && (ctx.user?.role ?? 0) < ADMIN_ROLE) {
            throw PluginRouteError.forbidden("only administrators can change translation settings for a run");
          }
          const jobSettings = await readJobSettingsInput(input.settings, options, await dependencies.getEnv(), dependencies, ctx.log);
          const settings = await translationSettings(options, targetLocale, ctx.settings, ctx.log, dependencies, jobSettings);
          if (settings.debugEnabled && (ctx.user?.role ?? 0) >= ADMIN_ROLE) {
            debug = createTranslationDebugCollector({
              operation: "content",
              provider: options.provider.kind,
              model: settings.translator.modelId,
              requestInput: settings.requestInput,
              maxOutputTokens: settings.maxTokens,
              maxSegmentsPerBatch: null,
              sourceLocale: options.catalogs.defaultLocale,
              targetLocale,
              price: settings.price,
              labelSegment: (id) => contentSegmentLabel(id, Object.keys(values)),
            });
          }
          const part = input.part === undefined ? 0 : readPartIndex(input.part, plan.parts.length);
          const translations = part === 0 ? new Map<string, string>() : readEarlierParts(input, plan);
          const onValidationIssue =
            debug === undefined ? undefined : (segmentIds: string[], message: string) => debug?.markValidationIssue(message, segmentIds);
          translationStarted = true;
          const usage: TranslationUsage = emptyTokenUsage();
          // Picked blocks with no text, such as images, are copied without a model call.
          const copyOnly = plan.parts.length === 0 && blockKeys !== undefined;
          const result = copyOnly
            ? { translations: new Map<string, string>(), batchCount: 0 }
            : await translateContentPart(plan, part, {
                translator: settings.translator,
                glossary: settings.glossary,
                matchInflections: settings.matchInflections,
                pluralRules: settings.pluralRules,
                sourceLocale: localeTag(options, options.catalogs.defaultLocale),
                targetLocale: localeTag(options, targetLocale),
                ...(settings.promptInstruction === undefined ? {} : { promptInstruction: settings.promptInstruction }),
                onBatchAttempt: providerCallListener(
                  ctx.log,
                  { surface: "content", locale: targetLocale, price: settings.price, usage },
                  debug?.record,
                ),
                ...(debug === undefined ? {} : { onValidationIssue }),
                signal: ctx.request.signal,
              });
          for (const [id, text] of result.translations) translations.set(id, text);
          const next =
            part + 1 < plan.parts.length
              ? {
                  part: part + 1,
                  partCount: plan.parts.length,
                  fingerprint: plan.fingerprint,
                  translations: Object.fromEntries(translations),
                }
              : null;
          const patch = next === null ? applyContentTranslations(plan, translations, onValidationIssue) : null;
          const trace = debug === undefined ? {} : { debug: debug.finish(result.batchCount) };
          if (patch === null && next !== null)
            return { patch, batchCount: result.batchCount, next, usage, ...trace } satisfies TranslateContentResponse;
          if (patch === null) throw new Error("[polystella-emdash] no patch for the last part");
          const notice = contentNotice(plan, pickedValues(patch, blockKeys), { blocksSeparately: true });
          // Source order, so the browser can merge the picked blocks into an unsaved form as well.
          const translatedBlocks: Record<string, unknown[]> = {};
          for (const [field, keys] of Object.entries(blockKeys ?? {})) {
            const translated = patch[field];
            if (!Array.isArray(translated)) continue;
            translatedBlocks[field] = translated;
            patch[field] = mergePickedBlocks(target?.[field], translated, keys);
          }
          return {
            patch,
            batchCount: result.batchCount,
            ...(blockKeys === undefined ? {} : { translatedBlocks }),
            ...(notice === null ? {} : { notice }),
            ...(plan.unlistedBlockTypes.length === 0 ? {} : { unlistedBlockTypes: plan.unlistedBlockTypes }),
            usage,
            ...trace,
          } satisfies TranslateContentResponse;
        } catch (error) {
          if (error instanceof ContentTranslationInputError) throw PluginRouteError.badRequest(error.message);
          if (debug !== undefined && translationStarted) {
            const message = translationFailureMessage(error, ctx.log, "content", true, debug.id);
            const trace = debug.finish(undefined, message);
            return { patch: null, batchCount: trace.batchCount, error: message, debug: trace } satisfies TranslateContentResponse;
          }
          throwTranslationFailure(error, ctx.log, "content", translationStarted);
        }
      },
    },
    // What `translate-content` would warn about, read from the source alone, so an editor can stop before any model call.
    "translate-content/check": {
      permission: "content:edit_any",
      methods: ["POST"],
      async handler(ctx) {
        try {
          const { values, target, planOptions, blockKeys } = await contentTranslationRequest(
            ctx,
            options,
            dependencies,
            readRecord(ctx.input, "request body"),
          );
          const blocks = contentBlocks(planOptions, target);
          const misaligned = target === null ? [] : misalignedBlockFields(values, target);
          const blockList = {
            ...(Object.keys(blocks).length === 0 ? {} : { blocks }),
            ...(misaligned.length === 0 ? {} : { misalignedBlockFields: misaligned }),
          };
          let plan: ContentPlan;
          try {
            plan = await planContentTranslation(planOptions);
          } catch (error) {
            // The block list still lets an editor pick a part that fits.
            if (!(error instanceof ContentTooLargeError)) throw error;
            return { unlistedBlockTypes: [], notice: null, ...blockList, tooLarge: error.message } satisfies TranslateContentCheckResponse;
          }
          return {
            unlistedBlockTypes: plan.unlistedBlockTypes,
            notice: samePageLinksNotice(pickedValues(values, blockKeys)),
            ...blockList,
          } satisfies TranslateContentCheckResponse;
        } catch (error) {
          if (error instanceof ContentTranslationInputError) throw PluginRouteError.badRequest(error.message);
          throwTranslationFailure(error, ctx.log, "content check", false);
        }
      },
    },
    catalog: {
      permission: "plugins:manage",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const query = readRecord(ctx.input, "query");
        const locale = query.locale === undefined ? preferredCatalogLocale(options) : readString(query.locale, "locale");
        const view = await catalogView(
          options,
          ctx.settings,
          overrideStorage(ctx.storage),
          locale,
          inputOptions.catalogs.locales[inputOptions.catalogs.defaultLocale]?.dictionary,
          ignoreKey,
        );
        return { ...view, localeTags: localeTags() } satisfies CatalogViewResponse;
      },
    },
    "catalog/generate": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const locale = configuredTargetLocale(options, readString(input.locale, "locale"));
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
          const settings = await translationSettings(options, locale, ctx.settings, ctx.log, dependencies);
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
            pluralRules: settings.pluralRules,
            sourceLocale: localeTag(options, options.catalogs.defaultLocale),
            targetLocale: localeTag(options, locale),
            maxRetries: 2,
            messageSyntax,
            ...(settings.promptInstruction === undefined ? {} : { context: settings.promptInstruction }),
            onBatchAttempt: providerCallListener(ctx.log, { surface: "catalog", locale, price: settings.price, usage }, debug?.record),
            ...(debug === undefined ? {} : { onRetry: ({ error }) => debug?.markLastAttemptError(error) }),
            signal: ctx.request.signal,
          });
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
        const locale = configuredTargetLocale(options, readString(input.locale, "locale"));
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
        const locale = configuredTargetLocale(options, readString(readRecord(ctx.input, "request body").locale, "locale"));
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
        const locale = configuredTargetLocale(options, readString(input.locale, "locale"));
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
        const locale = configuredTargetLocale(options, readString(readRecord(ctx.input, "query").locale, "locale"));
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
    "translation-sandbox": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        let translationStarted = false;
        let debug: TranslationDebugCollector | undefined;
        try {
          const input = readRecord(ctx.input, "request body");
          const text = readText(input.text, "text", MAX_SANDBOX_CHARACTERS);
          if (text.length === 0) throw PluginRouteError.badRequest("text must not be empty");
          const targetLocale = configuredTargetLocale(options, readLocale(input.targetLocale, "targetLocale"));
          const model = readString(input.model, "model");
          if (!options.models.allowed.includes(model)) {
            throw PluginRouteError.badRequest("model must be allowed by deployment configuration");
          }
          const instructions =
            input.instructions === undefined ? "" : readText(input.instructions, "instructions", MAX_JOB_INSTRUCTION_CHARACTERS).trim();
          const settings = await translationSettings(options, targetLocale, ctx.settings, ctx.log, dependencies, { model, instructions });
          if (settings.debugEnabled && (ctx.user?.role ?? 0) >= ADMIN_ROLE) {
            debug = createTranslationDebugCollector({
              operation: "sandbox",
              provider: options.provider.kind,
              model: settings.translator.modelId,
              requestInput: settings.requestInput,
              maxOutputTokens: settings.maxTokens,
              maxSegmentsPerBatch: null,
              sourceLocale: options.catalogs.defaultLocale,
              targetLocale,
              price: settings.price,
              labelSegment: () => "text",
            });
          }
          const segment: Segment = { id: "sandbox:0", text };
          translationStarted = true;
          const usage: TranslationUsage = emptyTokenUsage();
          const result = await translateSegments({
            translator: settings.translator,
            segments: [segment],
            glossary: settings.glossary,
            matchInflections: settings.matchInflections,
            pluralRules: settings.pluralRules,
            sourceLocale: localeTag(options, options.catalogs.defaultLocale),
            targetLocale: localeTag(options, targetLocale),
            ...(settings.promptInstruction === undefined ? {} : { promptInstruction: settings.promptInstruction }),
            onBatchAttempt: providerCallListener(
              ctx.log,
              { surface: "sandbox", locale: targetLocale, price: settings.price, usage },
              debug?.record,
            ),
            signal: ctx.request.signal,
          });
          const translation = result.translations.get(segment.id);
          if (translation === undefined) {
            const message = "[polystella-emdash] missing translation for sandbox text";
            if (debug !== undefined) debug.markValidationIssue(message, [segment.id]);
            throw new Error(message);
          }
          return {
            translation,
            usage,
            ...(debug === undefined ? {} : { debug: debug.finish(result.batchCount) }),
          } satisfies TranslationSandboxResponse;
        } catch (error) {
          if (debug !== undefined && translationStarted) {
            const message = translationFailureMessage(error, ctx.log, "sandbox", true, debug.id);
            const trace = debug.finish(undefined, message);
            return { translation: null, error: message, debug: trace } satisfies TranslationSandboxResponse;
          }
          throwTranslationFailure(error, ctx.log, "sandbox", translationStarted);
        }
      },
    },
    ...createBatchJobRoutes(options, dependencies, batchJobHelpers),
    overrides: {
      public: true,
      cacheControl: "public, max-age=60, stale-while-revalidate=300",
      methods: ["GET"],
      async handler(ctx) {
        const locale = configuredTargetLocale(options, readString(readRecord(ctx.input, "query").locale, "locale"));
        if (!(await runtimeLocaleEnabled(ctx.settings, locale))) {
          return { enabled: false, overrides: {} } satisfies RuntimeOverridesResponse;
        }
        const overrides = usableOverrides(options, locale, await listOverrides(overrideStorage(ctx.storage), locale));
        return { enabled: true, overrides: applyCatalogOverrides(locale, {}, overrides) } satisfies RuntimeOverridesResponse;
      },
    },
    "translate-entry": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const request = parseTranslateEntryRequest(ctx.input);
        const prepared = await prepareTranslateEntry(ctx, options, dependencies, translateEntryHelpers, request);
        return executeTranslateEntry(ctx, options, dependencies, translateEntryHelpers, prepared);
      },
    },
  };
  return {
    ...routes,
    ...createAgentRoutes(routes, options, dependencies, translateEntryHelpers),
    openapi: {
      permission: "plugins:manage",
      methods: ["GET"],
      request: { body: "none" },
      response: "raw",
      async handler(ctx) {
        const document = createOpenApiDocument({ serverUrl: new URL(ctx.request.url).origin });
        return pluginResponse({
          status: 200,
          headers: { "content-type": "application/json; charset=utf-8" },
          body: { kind: "text", value: JSON.stringify(document) },
        });
      },
    },
  };
}

/** What EmDash's save hooks see: live data with any draft revision merged over it. `null` if the draft can't be read. */
async function savedEntryData(
  content: NonNullable<RouteContext["content"]>,
  collection: string,
  item: PluginContentItem,
): Promise<Record<string, unknown> | null> {
  const draftId = item.draftRevisionId;
  if (draftId === undefined || draftId === null) return item.data;
  const revision = await content.getRevision?.(collection, item.id, draftId);
  if (revision === undefined || revision === null) return null;
  return { ...item.data, ...Object.fromEntries(Object.entries(revision.data).filter(([key]) => !key.startsWith("_"))) };
}

async function aiTranslationTarget(ctx: RouteContext, input: Record<string, unknown>) {
  const collection = readString(input.collection, "collection");
  const entryId = readString(input.entryId, "entryId");
  const policy = await enabledCollectionPolicy(ctx.settings, collection);
  const item = await contentAccess(ctx).get(collection, entryId);
  if (item === null) throw PluginRouteError.notFound("content entry not found");
  const storage = ctx.storage[AI_TRANSLATIONS_COLLECTION];
  if (storage === undefined) throw PluginRouteError.internal("AI translation storage is unavailable");
  return { collection, entryId, item, policy, storage };
}

/** Shared input of the two routes that record an AI translation. The server derives locale and model itself. */
async function aiTranslationInput(ctx: RouteContext, options: PolystellaEmdashOptions, dependencies: PluginRouteDependencies) {
  const input = readRecord(ctx.input, "request body");
  const target = await aiTranslationTarget(ctx, input);
  const { policy, item } = target;
  // The queue translates every enabled field, so it sends none.
  const fields = input.fields === undefined ? policy.fields : [...new Set(readStringArray(input.fields, "fields", false))];
  if (fields.some((field) => !policy.fields.includes(field)))
    throw PluginRouteError.badRequest("fields must be enabled for the collection");
  if (item.locale === null) throw PluginRouteError.badRequest("entry has no locale");
  const locale = configuredTargetLocale(options, catalogLocale(options, item.locale, dependencies));
  const stored = await storedTranslationSettings(options, ctx.settings);
  const meta = {
    collection: target.collection,
    entryId: target.entryId,
    locale,
    model: (await runModelOverride(ctx, input, options)) ?? effectiveModelChoice(options, stored, locale).model,
    aiTranslatedAt: dependencies.now().toISOString(),
  };
  return { ...target, input, fields, meta };
}

/** What an editor should check by hand in a finished translation, or `null`. */
function contentNotice(plan: ContentPlan, patch: Record<string, unknown>, { blocksSeparately = false } = {}): string | null {
  const notices = [blocksSeparately ? null : unlistedBlocksNotice(plan), samePageLinksNotice(patch)].filter((notice) => notice !== null);
  return notices.length === 0 ? null : notices.join(" ");
}

/** The model a batch run chose: the queue sends its `jobId`, an administrator's browser run sends `model`. */
async function runModelOverride(
  ctx: RouteContext,
  input: Record<string, unknown>,
  options: PolystellaEmdashOptions,
): Promise<string | null> {
  if (input.jobId !== undefined) {
    const job = await readBatchJob(batchStorage(ctx.storage).jobs, readString(input.jobId, "jobId"));
    return job?.settings?.model ?? null;
  }
  if (input.model === undefined) return null;
  const model = readString(input.model, "model");
  if ((ctx.user?.role ?? 0) < ADMIN_ROLE) throw PluginRouteError.forbidden("only administrators can choose the model of a run");
  if (!options.models.allowed.includes(model)) throw PluginRouteError.badRequest("model must be allowed by deployment configuration");
  return model;
}

function recordValue(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function contentAccess(ctx: RouteContext): NonNullable<RouteContext["content"]> {
  if (ctx.content === undefined) throw PluginRouteError.internal("content access is unavailable");
  return ctx.content;
}

async function collectionSchema(ctx: RouteContext, collection: string): Promise<CollectionSchemaInfo> {
  if (ctx.schema === undefined) throw PluginRouteError.internal("schema access is unavailable");
  const schema = await ctx.schema.getCollection(collection);
  if (schema === null) throw PluginRouteError.notFound("collection not found");
  return schema;
}

function readPartIndex(value: unknown, partCount: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= partCount) {
    throw PluginRouteError.badRequest(`part must be an integer from 0 to ${partCount - 1}`);
  }
  return value;
}

/** Translations of earlier parts, sent back by the browser; only valid for the same source text. */
function readEarlierParts(input: Record<string, unknown>, plan: ContentPlan): Map<string, string> {
  if (input.fingerprint !== plan.fingerprint) throw PluginRouteError.conflict(SOURCE_CHANGED);
  const ids = new Set(plan.segments.map(({ id }) => id));
  const translations = new Map<string, string>();
  for (const [id, text] of Object.entries(readRecord(input.translations, "translations"))) {
    if (!ids.has(id) || typeof text !== "string")
      throw PluginRouteError.badRequest("translations must map this entry's segment ids to text");
    translations.set(id, text);
  }
  return translations;
}

function blocksFieldSlugs(schema: CollectionSchemaInfo): string[] {
  return schema.fields.filter((field) => field.type === "blocks").map((field) => field.slug);
}

function isTranslatableField(schema: CollectionSchemaInfo, policy: CollectionPolicy, slug: string): boolean {
  const field = schema.fields.find((candidate) => candidate.slug === slug);
  if (field === undefined || !field.translatable) return false;
  return field.type === "repeater" ? translatableSubFields(schema, policy, slug).length > 0 : TRANSLATABLE_FIELD_TYPES.has(field.type);
}

/** The policy's subfields for a repeater that the schema still has with a text or image type. */
function translatableSubFields(schema: CollectionSchemaInfo, policy: CollectionPolicy, slug: string): string[] {
  const field = schema.fields.find((candidate) => candidate.slug === slug);
  const chosen = policy.subFields !== undefined && Object.hasOwn(policy.subFields, slug) ? policy.subFields[slug] : undefined;
  if (field?.type !== "repeater" || chosen === undefined) return [];
  const supported = new Set(
    (field.validation?.subFields ?? []).filter((subField) => TRANSLATABLE_SUBFIELD_TYPES.has(subField.type)).map(({ slug }) => slug),
  );
  return chosen.filter((subField) => supported.has(subField));
}

function repeaterSubFields(schema: CollectionSchemaInfo, policy: CollectionPolicy, fields: readonly string[]): Record<string, string[]> {
  return Object.fromEntries(
    fields.flatMap((slug) => {
      const subFields = translatableSubFields(schema, policy, slug);
      return subFields.length === 0 ? [] : [[slug, subFields]];
    }),
  );
}

/** Checks a `translate-content` request and loads what to plan; shared with its warning check. */
async function contentTranslationRequest(
  ctx: RouteContext,
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  input: Record<string, unknown>,
): Promise<{
  targetLocale: string;
  values: Record<string, unknown>;
  blockKeys: Record<string, string[]> | undefined;
  /** The target entry's data with its draft merged over it; `null` on a source entry. */
  target: Record<string, unknown> | null;
  planOptions: ContentPlanOptions;
}> {
  const collection = readString(input.collection, "collection");
  const targetLocale = configuredTargetLocale(
    options,
    catalogLocale(options, readLocale(input.targetLocale, "targetLocale"), dependencies),
  );
  const entryId = readString(input.entryId, "entryId");
  const selectedFields = [...new Set(readStringArray(input.fields, "fields", false))];
  const policy = await enabledCollectionPolicy(ctx.settings, collection);
  if (selectedFields.length > MAX_CONTENT_FIELDS) {
    throw PluginRouteError.badRequest(`fields cannot contain more than ${MAX_CONTENT_FIELDS} values`);
  }
  const dataFields = selectedFields.filter((field) => !isSeoField(field));
  if (dataFields.some((field) => !policy.fields.includes(field))) {
    throw PluginRouteError.badRequest("fields must be enabled in PolyStella collection settings");
  }
  const schema = await collectionSchema(ctx, collection);
  const untranslatableField = dataFields.find((slug) => !isTranslatableField(schema, policy, slug));
  if (untranslatableField !== undefined) {
    throw PluginRouteError.badRequest(`field "${untranslatableField}" is not a translatable text field in the collection schema`);
  }
  const seoSelected = dataFields.length < selectedFields.length;
  if (seoSelected && !schema.hasSeo) throw PluginRouteError.badRequest("the collection has no SEO fields");
  const { item, isSourceEntry, values } = await loadTranslationSource(
    ctx,
    options,
    dependencies,
    collection,
    entryId,
    targetLocale,
    selectedFields,
  );
  // Only the open editor takes SEO text: a created draft gets `data` only.
  if (seoSelected && isSourceEntry) throw PluginRouteError.badRequest("SEO fields are translated only on a target-locale entry");
  const blockKeys = readBlockKeys(input.blocks, dataFields);
  // Unpicked blocks keep the target's own version, which a source entry doesn't have.
  if (blockKeys !== undefined && isSourceEntry) throw PluginRouteError.badRequest("blocks are picked only on a target-locale entry");
  // EmDash saves patched SEO text at once, so on a published or scheduled entry it would go live unreviewed.
  if (seoSelected && item.status !== "draft" && !(await storedTranslationSettings(options, ctx.settings)).translateSeoWhenPublished) {
    throw PluginRouteError.badRequest(
      "SEO fields of a published or scheduled entry can't be translated; an administrator can allow it in Translation settings",
    );
  }
  const planOptions = {
    values,
    repeaterSubFields: repeaterSubFields(schema, policy, dataFields),
    blockFields: options.blockFields,
    blocksFieldSlugs: blocksFieldSlugs(schema),
  };
  // Unpicked blocks keep the draft's version, which may differ from the live one.
  const targetData = isSourceEntry ? null : await savedEntryData(contentAccess(ctx), collection, item);
  if (blockKeys !== undefined && targetData === null) {
    throw PluginRouteError.conflict("PolyStella couldn't read this entry's draft, so it didn't translate the picked blocks. Try again.");
  }
  const misalignedField =
    blockKeys === undefined || targetData === null
      ? undefined
      : misalignedBlockFields(values, targetData).find((field) => Object.hasOwn(blockKeys, field));
  if (misalignedField !== undefined) {
    throw PluginRouteError.badRequest(
      `the blocks of "${misalignedField}" don't line up with the source's, so picked blocks could replace the wrong text; translate the whole field`,
    );
  }
  return {
    targetLocale,
    values,
    blockKeys,
    target: isSourceEntry ? null : (targetData ?? item.data),
    planOptions: { ...planOptions, blockKeys },
  };
}

function readBlockKeys(value: unknown, fields: readonly string[]): Record<string, string[]> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(readRecord(value, "blocks")).map(([field, keys]) => {
      if (!fields.includes(field)) throw PluginRouteError.badRequest("blocks can only pick blocks of selected fields");
      return [field, [...new Set(readStringArray(keys, `blocks.${field}`, false))]];
    }),
  );
}

async function loadTranslationSource(
  ctx: RouteContext,
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  collection: string,
  entryId: string,
  targetLocale: string,
  fields: readonly string[],
): Promise<{ item: PluginContentItem; isSourceEntry: boolean; sourceItem: PluginContentItem; values: Record<string, unknown> }> {
  if (ctx.content === undefined) throw PluginRouteError.internal("content access is unavailable");
  const item = await ctx.content.get(collection, entryId);
  if (item === null) throw PluginRouteError.notFound("content entry not found");
  // A source-locale entry is translated directly so the panel can create a missing locale.
  const isSourceEntry = sameContentLocale(item.locale, options.catalogs.defaultLocale, dependencies);
  if (!isSourceEntry && !sameContentLocale(item.locale, targetLocale, dependencies)) {
    throw PluginRouteError.badRequest("entry locale must match targetLocale or the source locale");
  }
  let sourceItem = item;
  if (!isSourceEntry) {
    const siblings = await ctx.content.getTranslations?.(collection, entryId);
    const sourceId = siblings?.translations.find((sibling) =>
      sameContentLocale(sibling.locale, options.catalogs.defaultLocale, dependencies),
    )?.id;
    sourceItem = (sourceId === undefined ? null : await ctx.content.get(collection, sourceId)) ?? item;
  }
  const values = Object.fromEntries(
    fields.flatMap((field) => {
      if (!isSeoField(field)) return Object.hasOwn(sourceItem.data, field) ? [[field, sourceItem.data[field]]] : [];
      const text = field === "seo.title" ? sourceItem.seo?.title : sourceItem.seo?.description;
      return typeof text === "string" && text.trim().length > 0 ? [[field, text]] : [];
    }),
  );
  if (Object.keys(values).length === 0) throw PluginRouteError.badRequest("selected fields have no saved values");
  return { item, isSourceEntry, sourceItem, values };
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
  settings: SettingsAccess,
  storage: StorageCollection,
  locale: string,
  source?: CatalogSource | undefined,
  ignoreKey?: IgnoreKey | undefined,
): Promise<Omit<CatalogViewResponse, "localeTags">> {
  const catalog = options.catalogs.locales[configuredTargetLocale(options, locale)];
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

async function translationSettings(
  options: PolystellaEmdashOptions,
  locale: string,
  settings: SettingsAccess,
  log: LogAccess,
  dependencies: PluginRouteDependencies,
  overrides: Partial<BatchJobSettings> | null = null,
): Promise<{
  translator: Translator;
  glossary: Glossary;
  matchInflections: boolean;
  pluralRules: GlossaryPluralRules | undefined;
  debugEnabled: boolean;
  maxTokens: number;
  promptInstruction?: string | undefined;
  /** For the debug trace: the extra Workers AI input each request carries. */
  requestInput: Readonly<Record<string, unknown>> | null;
  /** For `provider_call` cost estimates; `undefined` when the model's price is unknown. */
  price: ModelPrice | undefined;
}> {
  const [storedSettings, env] = await Promise.all([storedTranslationSettings(options, settings), dependencies.getEnv()]);
  const stored = storedSettings.locales[locale];
  if (stored === undefined) throw PluginRouteError.internal(`translation settings for ${locale} are unavailable`);
  const choice = effectiveModelChoice(options, storedSettings, locale);
  const modelOverride = overrides?.model ?? null;
  // A job's stored model may have been removed from the deployment since it started.
  if (modelOverride !== null && !options.models.allowed.includes(modelOverride)) {
    throw PluginRouteError.badRequest(`model ${modelOverride} is no longer allowed by deployment configuration`);
  }
  const model = modelOverride ?? choice.model;
  if (stored.glossaryText.length > MAX_GLOSSARY_CHARACTERS) {
    throw PluginRouteError.badRequest(`glossary text for ${locale} cannot exceed ${MAX_GLOSSARY_CHARACTERS} characters`);
  }
  const glossary = resolveGlossary(options.glossaryDefaults?.[locale], stored.glossaryMode, stored.glossaryText.trim());
  const configuredInstruction = resolveInstructions(
    options.rules ?? [],
    storedSettings.instructions.mode,
    storedSettings.instructions.text.trim(),
  );
  if (configuredInstruction.length > MAX_INSTRUCTION_CHARACTERS) {
    throw PluginRouteError.badRequest(`translation instructions cannot exceed ${MAX_INSTRUCTION_CHARACTERS} characters`);
  }
  const promptInstruction = [configuredInstruction, overrides?.instructions?.trim() ?? ""].filter((text) => text.length > 0).join("\n");
  const maxTokens = overrides?.maxTokens ?? storedSettings.maxTokens ?? defaultMaxTokens(options);
  // An admin's thinking choice goes with the model they picked; the code default comes from `models.params`.
  const effort = overrides?.reasoning ?? (model === choice.model ? choice.reasoning : null);
  const thinking = await reasoningInput(options, env, model, effort, dependencies, log);
  // After `reasoningInput`, so a settled catalog lookup is reused instead of fetched twice.
  const price = await modelPrice(options, env, model, dependencies);
  const translator = createTranslator(options, env, model, locale, log, dependencies, maxTokens, thinking);
  return {
    translator,
    requestInput: workersAIRequestParams(translatorParams(options, model, locale, thinking)) ?? null,
    glossary,
    matchInflections: options.glossaryMatchInflections === true,
    pluralRules: options.glossaryPluralRules,
    debugEnabled: storedSettings.debugEnabled,
    maxTokens,
    price,
    ...(promptInstruction.length === 0 ? {} : { promptInstruction }),
  };
}

/** Settings an administrator chose for a job; `null` when they change nothing. */
async function readJobSettingsInput(
  value: unknown,
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  dependencies: PluginRouteDependencies,
  log: LogAccess,
): Promise<BatchJobSettings | null> {
  if (value === undefined || value === null) return null;
  const input = readRecord(value, "settings");
  const model = input.model === undefined || input.model === null ? null : readString(input.model, "settings.model");
  if (model !== null && !options.models.allowed.includes(model)) {
    throw PluginRouteError.badRequest("settings.model must be allowed by deployment configuration");
  }
  const reasoning = input.reasoning === undefined || input.reasoning === null ? null : readString(input.reasoning, "settings.reasoning");
  if (reasoning !== null) {
    if (model === null) throw PluginRouteError.badRequest("settings.reasoning needs settings.model");
    const capability = await readReasoningCapability(options, env, model, dependencies, log);
    if (capability?.has(reasoning) !== true)
      throw PluginRouteError.badRequest(`settings.reasoning is not a thinking effort ${model} accepts`);
  }
  const maxTokens = input.maxTokens === undefined || input.maxTokens === null ? null : input.maxTokens;
  if (maxTokens !== null && !isMaxTokens(maxTokens)) {
    throw PluginRouteError.badRequest(`settings.maxTokens must be null or an integer from ${MIN_MAX_TOKENS} to ${MAX_MAX_TOKENS}`);
  }
  const instructions =
    input.instructions === undefined ? "" : readText(input.instructions, "settings.instructions", MAX_JOB_INSTRUCTION_CHARACTERS).trim();
  if (model === null && maxTokens === null && instructions.length === 0) return null;
  return { model, reasoning, maxTokens, instructions };
}

/** Catalog failures become a 503 so callers can tell them apart from "no switch". */
async function readReasoningCapability(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  model: string,
  dependencies: PluginRouteDependencies,
  log: LogAccess,
): Promise<ReasoningCapability | null> {
  try {
    return await reasoningCapability(options, env, model, dependencies);
  } catch (error) {
    log.warn("PolyStella could not read the Workers AI model catalog", {
      model,
      error: error instanceof Error ? error.message : String(error),
    });
    throw new PluginRouteError("MODEL_CATALOG_UNAVAILABLE", "PolyStella could not read this model's thinking options from Workers AI", 503);
  }
}

/** Fails soft: a translation runs with the model's default thinking rather than not at all. */
async function reasoningInput(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  model: string,
  effort: string | null,
  dependencies: PluginRouteDependencies,
  log: LogAccess,
): Promise<Readonly<Record<string, unknown>> | undefined> {
  if (effort === null) return undefined;
  try {
    const input = (await readReasoningCapability(options, env, model, dependencies, log))?.get(effort);
    if (input === undefined) log.warn("PolyStella ignored a thinking effort the model does not accept", { model, effort });
    return input;
  } catch {
    return undefined;
  }
}

function preferredCatalogLocale(options: PolystellaEmdashOptions): string {
  const locale = targetLocales(options)[0];
  if (locale === undefined) throw PluginRouteError.badRequest("no target locales are configured");
  return locale;
}

function configuredLocale(options: PolystellaEmdashOptions, locale: string): string {
  if (!Object.hasOwn(options.catalogs.locales, locale)) throw PluginRouteError.notFound(`unknown locale "${locale}"`);
  return locale;
}

function configuredTargetLocale(options: PolystellaEmdashOptions, locale: string): string {
  const configured = configuredLocale(options, locale);
  if (configured === options.catalogs.defaultLocale) {
    throw PluginRouteError.badRequest(`"${locale}" is the source locale; locale must be a translation target`);
  }
  return configured;
}

// EmDash 1.3 stamps new content with the Astro locale path ("fr"); catalogs use codes ("fr-FR").
function contentLocale(locale: string, dependencies: PluginRouteDependencies): string {
  const aliases = dependencies.localeAliases?.() ?? getI18nConfig()?.localeAliases ?? {};
  const lower = locale.toLowerCase();
  return Object.entries(aliases).find(([code]) => code.toLowerCase() === lower)?.[1] ?? locale;
}

function sameContentLocale(left: string | null, right: string, dependencies: PluginRouteDependencies): boolean {
  return left !== null && contentLocale(left, dependencies).toLowerCase() === contentLocale(right, dependencies).toLowerCase();
}

function adminLocaleTags(options: PolystellaEmdashOptions, dependencies: PluginRouteDependencies): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const code of Object.keys(options.catalogs.locales)) {
    const tag = localeTag(options, code);
    if (tag === code) continue;
    tags[code.toLowerCase()] = tag;
    tags[contentLocale(code, dependencies).toLowerCase()] = tag;
  }
  return tags;
}

// ponytail: first matching code wins when one Astro path lists several catalog codes.
function catalogLocale(options: PolystellaEmdashOptions, locale: string, dependencies: PluginRouteDependencies): string {
  if (Object.hasOwn(options.catalogs.locales, locale)) return locale;
  return Object.keys(options.catalogs.locales).find((candidate) => sameContentLocale(candidate, locale, dependencies)) ?? locale;
}
