import {
  emptyTokenUsage,
  type Glossary,
  type GlossaryInflectionRules,
  type ModelPrice,
  type Translator,
} from "@cloudflare/polystella-core";
import {
  invalidateObjectCache,
  PluginRouteError,
  type CollectionSchemaInfo,
  type LogAccess,
  type PluginContentItem,
  type RouteContext,
  type SettingsAccess,
} from "emdash";

import {
  AI_TRANSLATIONS_CACHE_NAMESPACE,
  AI_TRANSLATIONS_COLLECTION,
  mergedFieldHashes,
  readFieldHashes,
  type AiTranslationRecord,
} from "../../ai-translations.js";
import {
  isSeoField,
  MAX_CHECK_BLOCKS,
  MAX_CONTENT_FIELDS,
  MAX_ENTRY_ID_LENGTH,
  MAX_PICKED_BLOCKS,
  MAX_SYNC_TRANSLATE_PARTS,
  mergePickedBlocks,
  SYNC_TRANSLATE_TIMEOUT_MS,
  TRANSLATE_ENTRY_ACTIONS,
  type CollectionPolicy,
  type ContentBlockSummary,
  type TranslateEntryAction,
  type TranslateEntryResponse,
  type TranslateEntryTarget,
  type TranslationUsage,
} from "../../contracts.js";
import { providerCallListener } from "../events.js";
import { localeTag, type PolystellaEmdashOptions } from "../options.js";
import { enabledCollectionPolicy } from "../settings-storage.js";
import {
  applyContentTranslations,
  contentBlocks,
  ContentTooLargeError,
  ContentTranslationInputError,
  misalignedBlockFields,
  pickedValues,
  planContentTranslation,
  samePageLinksNotice,
  translateContentPart,
  unlistedBlocksNotice,
  type ContentPlan,
  type ContentPlanOptions,
} from "../translate-content.js";
import { throwTranslationFailure } from "./failures.js";
import type { ContentWriteRuntime, PluginRouteDependencies } from "./provider.js";
import { isRecord, readBoolean, readLocale, readRecord, readString, readStringArray } from "./validators.js";

interface TranslateEntryRequest {
  collection: string;
  sourceEntryId: string;
  targetLocale: string;
  fields: string[];
  blocks?: Record<string, string[]> | undefined;
  action: TranslateEntryAction;
  /** Publish the saved draft as soon as it is written; MCP callers need `agentsMayPublish`. */
  publish: boolean;
}

export interface TranslateEntryHelpers {
  configuredTargetLocale(locale: string): string;
  catalogLocale(locale: string): string;
  contentLocale(locale: string): string;
  sameContentLocale(left: string | null, right: string): boolean;
  collectionSchema(ctx: RouteContext, collection: string): Promise<CollectionSchemaInfo>;
  isTranslatableField(schema: CollectionSchemaInfo, policy: CollectionPolicy, slug: string): boolean;
  repeaterSubFields(schema: CollectionSchemaInfo, policy: CollectionPolicy, fields: readonly string[]): Record<string, string[]>;
  blocksFieldSlugs(schema: CollectionSchemaInfo): string[];
  savedEntryData(ctx: RouteContext, collection: string, item: PluginContentItem): Promise<Record<string, unknown> | null>;
  translationSettings(
    locale: string,
    settings: SettingsAccess,
    log: LogAccess,
  ): Promise<{
    translator: Translator;
    glossary: Glossary;
    matchInflections: boolean;
    inflectionRules: GlossaryInflectionRules | undefined;
    promptInstruction?: string | undefined;
    price: ModelPrice | undefined;
  }>;
}

interface PreparedTranslateEntry {
  request: TranslateEntryRequest;
  targetLocale: string;
  targetContentLocale: string;
  policy: CollectionPolicy;
  schema: CollectionSchemaInfo;
  sourceItem: PluginContentItem;
  values: Record<string, unknown>;
  /** Collection fields (everything except `seo.*`). */
  dataFields: string[];
  /** `seo.title` / `seo.description`, translated into the draft's SEO panel. */
  seoFields: string[];
  planOptions: ContentPlanOptions;
  plan: ContentPlan | null;
  fits: boolean;
  tooLarge?: string | undefined;
  target: TranslateEntryTarget;
  targetSlug: string | null;
  targetData: Record<string, unknown> | null;
  targetRev: string | null;
  unmatchedBlockKeys: Record<string, string[]>;
  misalignedBlockFields: string[];
}

/** Parses and allow-lists only the fields `translate-entry` accepts. */
export function parseTranslateEntryRequest(raw: unknown): TranslateEntryRequest {
  const input = readRecord(raw, "request body");
  const collection = readString(input.collection, "collection");
  const sourceEntryId = readString(input.sourceEntryId, "sourceEntryId");
  if (sourceEntryId.length > MAX_ENTRY_ID_LENGTH) {
    throw PluginRouteError.badRequest(`sourceEntryId cannot be longer than ${MAX_ENTRY_ID_LENGTH} characters`);
  }
  const targetLocale = readLocale(input.targetLocale, "targetLocale");
  const fields = [...new Set(readStringArray(input.fields, "fields", false))];
  if (fields.length > MAX_CONTENT_FIELDS) {
    throw PluginRouteError.badRequest(`fields cannot contain more than ${MAX_CONTENT_FIELDS} values`);
  }
  const blocks = readPickedBlocks(input.blocks, fields);
  const action = input.action === undefined ? "createDraft" : readAction(input.action);
  const publish = input.publish === undefined ? false : readBoolean(input.publish, "publish");
  if (action === "check" && publish) throw PluginRouteError.badRequest("publish applies to createDraft or updateDraft, not check");
  return { collection, sourceEntryId, targetLocale, fields, ...(blocks === undefined ? {} : { blocks }), action, publish };
}

/** Validates policy, schema, source/target state, block keys and synchronous size limits without calling the model. */
export async function prepareTranslateEntry(
  ctx: RouteContext,
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  helpers: TranslateEntryHelpers,
  request: TranslateEntryRequest,
): Promise<PreparedTranslateEntry> {
  if (ctx.content === undefined) throw PluginRouteError.internal("content access is unavailable");
  const targetLocale = helpers.configuredTargetLocale(helpers.catalogLocale(request.targetLocale));
  const targetContentLocale = helpers.contentLocale(targetLocale);
  const policy = await enabledCollectionPolicy(ctx.settings, request.collection);

  const seoFields = request.fields.filter(isSeoField);
  const dataFields = request.fields.filter((field) => !isSeoField(field));
  if (dataFields.some((field) => !policy.fields.includes(field))) {
    throw PluginRouteError.badRequest("fields must be enabled in PolyStella collection settings");
  }
  const schema = await helpers.collectionSchema(ctx, request.collection);
  const untranslatable = dataFields.find((slug) => !helpers.isTranslatableField(schema, policy, slug));
  if (untranslatable !== undefined) {
    throw PluginRouteError.badRequest(`field "${untranslatable}" is not a translatable text field in the collection schema`);
  }
  if (seoFields.length > 0 && !schema.hasSeo) throw PluginRouteError.badRequest("the collection has no SEO fields");
  if (request.action === "createDraft" && request.blocks !== undefined) {
    throw PluginRouteError.badRequest("blocks can only be picked when checking or updating an existing draft");
  }

  const sourceItem = await ctx.content.get(request.collection, request.sourceEntryId);
  if (sourceItem === null) throw PluginRouteError.notFound("source content entry not found");
  if (!helpers.sameContentLocale(sourceItem.locale, options.catalogs.defaultLocale)) {
    throw PluginRouteError.badRequest("sourceEntryId must be an entry in the source locale");
  }

  // Sorted so `plan.fingerprint` and MCP `confirm` do not depend on the caller's field order.
  const values = Object.fromEntries([
    ...[...dataFields].sort().flatMap((field) => (Object.hasOwn(sourceItem.data, field) ? [[field, sourceItem.data[field]]] : [])),
    ...[...seoFields].sort().flatMap((field) => {
      const text = field === "seo.title" ? sourceItem.seo?.title : sourceItem.seo?.description;
      return typeof text === "string" && text.trim().length > 0 ? [[field, text]] : [];
    }),
  ]);
  if (Object.keys(values).length === 0) {
    throw PluginRouteError.badRequest("selected fields have no saved values");
  }

  if (ctx.content.getTranslations === undefined) {
    throw PluginRouteError.internal("translation lookup is unavailable");
  }
  const siblings = await ctx.content.getTranslations(request.collection, request.sourceEntryId);
  const sibling = siblings.translations.find((candidate) => helpers.sameContentLocale(candidate.locale, targetLocale));

  let target: TranslateEntryTarget = {
    exists: sibling !== undefined,
    id: sibling?.id ?? null,
    locale: sibling?.locale ?? targetContentLocale,
    status: sibling?.status ?? null,
  };
  let targetSlug: string | null = sibling?.slug ?? null;
  let targetData: Record<string, unknown> | null = null;
  let targetRev: string | null = null;

  if (request.action === "createDraft") {
    if (sibling !== undefined) {
      throw PluginRouteError.conflict(`A ${targetLocale} translation already exists. Use action "updateDraft" to update it.`);
    }
  } else if (request.action === "updateDraft") {
    if (sibling === undefined) {
      throw PluginRouteError.notFound(`No ${targetLocale} translation exists yet. Use action "createDraft" to create one.`);
    }
    const current = await withRuntime(dependencies, (runtime) => runtime.handleContentGet(request.collection, sibling.id, target.locale));
    if (!current.success) throw mapRuntimeError(current.error, "Could not read the existing translation");
    const item = current.data?.item;
    const rev = current.data?._rev;
    if (item === undefined || rev === undefined) {
      throw PluginRouteError.conflict("Could not read the existing translation's revision token. Try again.");
    }
    if (item.status !== "draft") {
      throw PluginRouteError.conflict(`Only draft translations can be updated by translate-entry; this translation is ${item.status}.`);
    }
    target = { exists: true, id: item.id, locale: item.locale ?? target.locale, status: item.status };
    targetSlug = item.slug;
    targetData = item.data;
    targetRev = rev;
  } else if (sibling !== undefined) {
    const existingItem = await ctx.content.get(request.collection, sibling.id);
    if (existingItem !== null) {
      const saved = await helpers.savedEntryData(ctx, request.collection, existingItem);
      targetSlug = existingItem.slug;
      targetData = saved ?? existingItem.data;
      target = { exists: true, id: existingItem.id, locale: existingItem.locale ?? target.locale, status: existingItem.status };
    }
  }

  const planOptions: ContentPlanOptions = {
    values,
    repeaterSubFields: helpers.repeaterSubFields(schema, policy, dataFields),
    blockFields: options.blockFields,
    blocksFieldSlugs: helpers.blocksFieldSlugs(schema),
    ...(request.blocks === undefined ? {} : { blockKeys: request.blocks }),
  };

  let plan: ContentPlan | null = null;
  let fits = true;
  let tooLarge: string | undefined;
  try {
    plan = await planContentTranslation(planOptions);
  } catch (error) {
    if (request.action === "check" && error instanceof ContentTooLargeError) {
      fits = false;
      tooLarge = error.message;
    } else if (error instanceof ContentTranslationInputError) {
      throw PluginRouteError.badRequest(error.message);
    } else {
      throw error;
    }
  }

  if (plan !== null && plan.parts.length > MAX_SYNC_TRANSLATE_PARTS) {
    const message = `This selection needs ${plan.parts.length} translation parts, exceeding the synchronous limit of ${MAX_SYNC_TRANSLATE_PARTS}. Pick fewer fields or blocks, or use a batch job for whole-entry translation.`;
    if (request.action === "check") {
      fits = false;
      tooLarge = message;
    } else {
      throw PluginRouteError.badRequest(message);
    }
  }

  const misaligned = targetData === null ? [] : misalignedBlockFields(values, targetData);
  const unmatchedBlockKeys = request.blocks !== undefined && targetData !== null ? findUnmatchedBlockKeys(request.blocks, targetData) : {};
  if (request.action === "updateDraft" && request.blocks !== undefined) {
    const misalignedField = misaligned.find((field) => Object.hasOwn(request.blocks ?? {}, field));
    if (misalignedField !== undefined) {
      throw PluginRouteError.badRequest(
        `the blocks of "${misalignedField}" don't line up with the source's, so picked blocks could replace the wrong text; translate the whole field`,
      );
    }
    if (Object.keys(unmatchedBlockKeys).length > 0) {
      throw PluginRouteError.conflict(unmatchedBlockKeysMessage(unmatchedBlockKeys));
    }
  }

  return {
    request,
    targetLocale,
    targetContentLocale,
    policy,
    schema,
    sourceItem,
    values,
    dataFields,
    seoFields,
    planOptions,
    plan,
    fits,
    ...(tooLarge === undefined ? {} : { tooLarge }),
    target,
    targetSlug,
    targetData,
    targetRev,
    unmatchedBlockKeys,
    misalignedBlockFields: misaligned,
  };
}

/** Builds the read-only `action: "check"` response without calling any translation model. */
function buildTranslateEntryCheckResponse(prepared: PreparedTranslateEntry): TranslateEntryResponse {
  const warnings: string[] = [];
  const rawBlocks = contentBlocks(prepared.planOptions, prepared.targetData);
  const blocks: Record<string, ContentBlockSummary[]> = {};
  for (const [field, items] of Object.entries(rawBlocks)) {
    if (items.length > MAX_CHECK_BLOCKS) {
      blocks[field] = items.slice(0, MAX_CHECK_BLOCKS);
      warnings.push(`Field "${field}" has ${items.length} blocks; showing the first ${MAX_CHECK_BLOCKS}.`);
    } else {
      blocks[field] = items;
    }
  }

  const unlistedBlockTypes = prepared.plan?.unlistedBlockTypes ?? [];
  const notice = prepared.plan === null ? null : samePageLinksNotice(pickedValues(prepared.values, prepared.request.blocks));
  const unlistedWarning = prepared.plan === null ? null : unlistedBlocksNotice(prepared.plan);
  if (unlistedWarning !== null) warnings.push(unlistedWarning);
  if (notice !== null) warnings.push(notice);
  if (prepared.target.exists && prepared.target.status !== null && prepared.target.status !== "draft") {
    warnings.push(`Target translation is ${prepared.target.status}; only draft translations can be updated by translate-entry.`);
  }
  if (prepared.seoFields.length > 0) {
    warnings.push("SEO text is written to the SEO panel and takes effect as soon as it is saved, even before the entry is published.");
  }
  if (prepared.misalignedBlockFields.length > 0) {
    warnings.push(
      `The blocks of ${prepared.misalignedBlockFields.map((field) => `"${field}"`).join(", ")} don't line up with the source's by _key, so picked blocks could replace the wrong text; translate the whole field.`,
    );
  }
  if (Object.keys(prepared.unmatchedBlockKeys).length > 0) {
    warnings.push(unmatchedBlockKeysMessage(prepared.unmatchedBlockKeys));
  }

  return {
    outcome: "checked",
    target: prepared.target,
    fits: prepared.fits,
    partCount: prepared.plan?.parts.length ?? 0,
    ...(prepared.tooLarge === undefined ? {} : { tooLarge: prepared.tooLarge }),
    ...(Object.keys(blocks).length === 0 ? {} : { blocks }),
    ...(Object.keys(prepared.unmatchedBlockKeys).length === 0 ? {} : { unmatchedBlockKeys: prepared.unmatchedBlockKeys }),
    ...(prepared.misalignedBlockFields.length === 0 ? {} : { misalignedBlockFields: prepared.misalignedBlockFields }),
    unlistedBlockTypes,
    notice,
    warnings,
  };
}

/** Translates all parts synchronously under one deadline, then creates or revision-guarded updates the draft. */
export async function executeTranslateEntry(
  ctx: RouteContext,
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  helpers: TranslateEntryHelpers,
  prepared: PreparedTranslateEntry,
): Promise<TranslateEntryResponse> {
  if (prepared.request.action === "check") return buildTranslateEntryCheckResponse(prepared);
  const { plan, targetLocale } = prepared;
  if (plan === null) throw PluginRouteError.badRequest(prepared.tooLarge ?? "entry cannot be translated synchronously");

  const settings = await helpers.translationSettings(targetLocale, ctx.settings, ctx.log);
  const timeoutMs = dependencies.syncTranslateTimeoutMs ?? SYNC_TRANSLATE_TIMEOUT_MS;
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([ctx.request.signal, deadline]);
  const usage: TranslationUsage = emptyTokenUsage();
  const translations = new Map<string, string>();
  let patch: Record<string, unknown>;
  try {
    for (const [partIndex] of plan.parts.entries()) {
      signal.throwIfAborted();
      const result = await translateContentPart(plan, partIndex, {
        translator: settings.translator,
        glossary: settings.glossary,
        matchInflections: settings.matchInflections,
        inflectionRules: settings.inflectionRules,
        sourceLocale: localeTag(options, options.catalogs.defaultLocale),
        targetLocale: localeTag(options, targetLocale),
        ...(settings.promptInstruction === undefined ? {} : { promptInstruction: settings.promptInstruction }),
        onBatchAttempt: providerCallListener(ctx.log, {
          surface: "content",
          locale: targetLocale,
          price: settings.price,
          usage,
        }),
        logger: ctx.log,
        signal,
      });
      for (const [id, text] of result.translations) translations.set(id, text);
    }
    signal.throwIfAborted();
    patch = applyContentTranslations(plan, translations);
  } catch (error) {
    if (deadline.aborted && !ctx.request.signal.aborted) throw translationTimeout();
    throwTranslationFailure(error, ctx.log, "content");
  }

  const notice = samePageLinksNotice(pickedValues(patch, prepared.request.blocks));
  if (prepared.request.blocks !== undefined && prepared.targetData !== null) {
    for (const [field, keys] of Object.entries(prepared.request.blocks)) {
      const translated = patch[field];
      if (Array.isArray(translated)) {
        patch[field] = mergePickedBlocks(prepared.targetData[field], translated, keys);
      }
    }
  }

  if (deadline.aborted && !ctx.request.signal.aborted) throw translationTimeout();
  signal.throwIfAborted();

  // SEO text lives in EmDash's SEO panel, not in the collection's `data`.
  const seoPatch: Record<string, unknown> = {};
  const seoWritten: string[] = [];
  for (const field of prepared.seoFields) {
    const value = patch[field];
    if (typeof value !== "string") continue;
    seoPatch[field === "seo.title" ? "title" : "description"] = value;
    seoWritten.push(field);
    delete patch[field];
  }
  const hasSeo = seoWritten.length > 0;
  const dataFieldsWritten = Object.keys(patch);
  const fieldsWritten = [...dataFieldsWritten, ...seoWritten];
  const warnings: string[] = [];
  const unlistedWarning = unlistedBlocksNotice(plan);
  if (unlistedWarning !== null) warnings.push(unlistedWarning);
  if (notice !== null) warnings.push(notice);

  if (prepared.request.action === "createDraft") {
    const saved = await withRuntime(dependencies, (runtime) =>
      runtime.handleContentCreate(prepared.request.collection, {
        data: { ...prepared.sourceItem.data, ...patch },
        ...(hasSeo ? { seo: seoPatch } : {}),
        slug: prepared.sourceItem.slug,
        locale: prepared.targetContentLocale,
        translationOf: prepared.sourceItem.id,
        ...(ctx.user?.id === undefined ? {} : { authorId: ctx.user.id }),
      }),
    );
    if (!saved.success) throw mapRuntimeError(saved.error, "Could not create the translated draft");
    const item = saved.data?.item;
    if (item === undefined) throw PluginRouteError.internal("EmDash did not return the created translation");

    const unselected = prepared.policy.fields.filter(
      (field) =>
        !fieldsWritten.includes(field) &&
        helpers.isTranslatableField(prepared.schema, prepared.policy, field) &&
        Object.hasOwn(prepared.sourceItem.data, field),
    );
    if (unselected.length > 0) {
      warnings.push(`Unselected fields (${unselected.join(", ")}) were copied untranslated from the source entry.`);
    }

    if (dataFieldsWritten.length > 0) {
      const flagWarning = await recordAiFlag(ctx, {
        collection: prepared.request.collection,
        entryId: item.id,
        locale: targetLocale,
        model: settings.translator.modelId,
        now: dependencies.now(),
        fields: dataFieldsWritten,
        data: item.data ?? { ...prepared.sourceItem.data, ...patch },
      });
      if (flagWarning !== null) warnings.push(flagWarning);
    }

    const published = await publishIfRequested(ctx, dependencies, prepared, item.id, saved.data?._rev, warnings);
    return {
      outcome: "created",
      translation: {
        id: item.id,
        locale: item.locale ?? prepared.targetContentLocale,
        slug: item.slug,
        published,
      },
      fieldsWritten,
      unlistedBlockTypes: plan.unlistedBlockTypes,
      notice,
      warnings,
      usage,
    };
  }

  const targetId = prepared.target.id;
  const targetRev = prepared.targetRev;
  if (targetId === null || targetRev === null) {
    throw PluginRouteError.internal("target draft revision is unavailable");
  }

  const { saved, refreshedData } = await withRuntime(dependencies, async (runtime) => {
    const updated = await runtime.handleContentUpdate(prepared.request.collection, targetId, {
      data: patch,
      ...(hasSeo ? { seo: seoPatch } : {}),
      _rev: targetRev,
      locale: prepared.target.locale,
      ...(ctx.user === undefined ? {} : { actor: { id: ctx.user.id, role: ctx.user.role } }),
    });
    if (!updated.success) return { saved: updated, refreshedData: null };
    const refreshed = await runtime.handleContentGet(prepared.request.collection, targetId, prepared.target.locale).catch(() => null);
    return { saved: updated, refreshedData: refreshed?.success === true ? (refreshed.data?.item?.data ?? null) : null };
  });

  if (!saved.success) {
    if (saved.error.code === "CONFLICT") {
      throw PluginRouteError.conflict(
        "The target draft changed while PolyStella was translating it, so nothing was overwritten. Re-check and try again.",
      );
    }
    throw mapRuntimeError(saved.error, "Could not update the translated draft");
  }

  const item = saved.data?.item;
  if (dataFieldsWritten.length > 0) {
    // On revisioned collections `item.data` is live data, so fall back to the merged draft when refresh fails.
    const flagWarning = await recordAiFlag(ctx, {
      collection: prepared.request.collection,
      entryId: targetId,
      locale: targetLocale,
      model: settings.translator.modelId,
      now: dependencies.now(),
      fields: dataFieldsWritten,
      data: refreshedData ?? { ...prepared.targetData, ...patch },
    });
    if (flagWarning !== null) warnings.push(flagWarning);
  }

  const savedRev = saved.saved?.rev ?? saved.data?._rev;
  return {
    outcome: "updated",
    translation: {
      id: targetId,
      locale: item?.locale ?? prepared.target.locale,
      slug: item?.slug ?? prepared.targetSlug,
      published: await publishIfRequested(ctx, dependencies, prepared, targetId, savedRev, warnings),
    },
    fieldsWritten,
    unlistedBlockTypes: plan.unlistedBlockTypes,
    notice,
    warnings,
    usage,
  };
}

/** Publishes the saved translation when asked; a failed publish keeps the draft and returns a warning. */
async function publishIfRequested(
  ctx: RouteContext,
  dependencies: PluginRouteDependencies,
  prepared: PreparedTranslateEntry,
  entryId: string,
  rev: string | undefined,
  warnings: string[],
): Promise<boolean> {
  if (!prepared.request.publish) return false;
  const publishOptions = {
    ...(rev === undefined ? {} : { _rev: rev }),
    ...(ctx.user === undefined ? {} : { actor: { id: ctx.user.id, role: ctx.user.role } }),
  };
  try {
    const published = await withRuntime(dependencies, (runtime) =>
      runtime.handleContentPublish(prepared.request.collection, entryId, publishOptions),
    );
    if (published.success) return true;
    const reason = published.error?.message ?? "unknown error";
    ctx.log.warn("PolyStella saved a translation but could not publish it", { entryId, reason });
    warnings.push(`Saved as a draft; publishing failed: ${reason}`);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log.warn("PolyStella saved a translation but could not publish it", { entryId, reason });
    warnings.push(`Saved as a draft; publishing failed: ${reason}`);
  }
  return false;
}

/**
 * Confirmation token for MCP saves that publish or replace, bound to caller, target revision, picked source values,
 * fields, blocks and `publish`. Guards against mistakes and stale plans; the administrator switches are the control.
 */
export async function translateEntryConfirmation(userId: string | null, prepared: PreparedTranslateEntry): Promise<string> {
  const canonicalBlocks =
    prepared.request.blocks === undefined
      ? null
      : Object.entries(prepared.request.blocks)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([field, keys]) => [field, [...new Set(keys)].sort()]);
  const canonical = JSON.stringify([
    "translate-entry",
    prepared.request.action,
    userId,
    prepared.request.collection,
    prepared.request.sourceEntryId,
    prepared.targetLocale,
    prepared.target.id,
    prepared.targetRev,
    prepared.request.publish,
    prepared.plan?.fingerprint ?? null,
    pickedValues(prepared.values, prepared.request.blocks),
    [...prepared.request.fields].sort(),
    canonicalBlocks,
  ]);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical)));
  return Array.from(digest.slice(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function describeTranslateEntryPlan(prepared: PreparedTranslateEntry): string {
  const fields = prepared.request.fields;
  const blocks = prepared.request.blocks;
  const fieldScope = fields
    .map((field) => {
      const picked = blocks !== undefined && Object.hasOwn(blocks, field) ? blocks[field] : undefined;
      if (picked !== undefined) {
        return `${field} (${picked.length} picked ${picked.length === 1 ? "block" : "blocks"} replaced in place)`;
      }
      return isSeoField(field) ? `${field} (SEO text)` : `${field} (replaced entirely)`;
    })
    .join(", ");
  const creates = !prepared.target.exists;
  const lines = [
    creates
      ? `Create a ${prepared.targetLocale} draft of "${prepared.request.collection}" entry "${prepared.request.sourceEntryId}".`
      : `Update existing ${prepared.targetLocale} draft "${prepared.target.id ?? ""}" in "${prepared.request.collection}" from source entry "${prepared.request.sourceEntryId}".`,
    `Changes: ${fieldScope}.`,
  ];
  if (prepared.seoFields.length > 0) {
    lines.push("SEO text takes effect as soon as it is saved, before the entry is published.");
  }
  lines.push(
    prepared.request.publish
      ? "Each translation is published as soon as it is saved, without review."
      : creates
        ? "The new draft is saved without publishing."
        : "Saves into the existing draft without publishing.",
  );
  lines.push("Send the same call with this confirm value to go ahead.");
  return lines.join(" ");
}

function translationTimeout(): PluginRouteError {
  return new PluginRouteError(
    "TRANSLATION_TIMEOUT",
    "Translating this entry timed out before saving. Translate fewer fields or blocks at once, or use a batch job for whole-entry translation.",
    504,
  );
}

async function defaultWithContentRuntime<T>(run: (runtime: ContentWriteRuntime) => Promise<T>): Promise<T> {
  // Loaded lazily: `emdash/middleware` imports Astro virtual modules that only resolve inside an EmDash site build.
  const { withEmDashRuntime } = await import("emdash/middleware");
  return withEmDashRuntime((runtime) => run(runtime));
}

function withRuntime<T>(dependencies: PluginRouteDependencies, run: (runtime: ContentWriteRuntime) => Promise<T>): Promise<T> {
  return (dependencies.withContentRuntime ?? defaultWithContentRuntime)(run);
}

function readAction(value: unknown): TranslateEntryAction {
  const action = TRANSLATE_ENTRY_ACTIONS.find((candidate) => candidate === value);
  if (action === undefined) throw PluginRouteError.badRequest(`action must be one of ${TRANSLATE_ENTRY_ACTIONS.join(", ")}`);
  return action;
}

function readPickedBlocks(value: unknown, fields: readonly string[]): Record<string, string[]> | undefined {
  if (value === undefined) return undefined;
  const entries = Object.entries(readRecord(value, "blocks"));
  if (entries.length === 0) return undefined;
  return Object.fromEntries(
    entries.map(([field, keys]) => {
      if (!fields.includes(field)) throw PluginRouteError.badRequest("blocks can only pick blocks of selected fields");
      const unique = [...new Set(readStringArray(keys, `blocks.${field}`, false))];
      if (unique.length > MAX_PICKED_BLOCKS) {
        throw PluginRouteError.badRequest(`blocks.${field} cannot contain more than ${MAX_PICKED_BLOCKS} block keys`);
      }
      if (unique.some((key) => key.length > MAX_ENTRY_ID_LENGTH)) {
        throw PluginRouteError.badRequest(`blocks.${field} keys cannot be longer than ${MAX_ENTRY_ID_LENGTH} characters`);
      }
      return [field, unique];
    }),
  );
}

function findUnmatchedBlockKeys(
  blocks: Readonly<Record<string, readonly string[]>>,
  targetData: Record<string, unknown>,
): Record<string, string[]> {
  const unmatched: Record<string, string[]> = {};
  for (const [field, keys] of Object.entries(blocks)) {
    const targetBlocks = Object.hasOwn(targetData, field) ? targetData[field] : undefined;
    const targetKeys = new Set(
      Array.isArray(targetBlocks)
        ? targetBlocks.flatMap((block) => (isRecord(block) && typeof block._key === "string" && block._key.length > 0 ? [block._key] : []))
        : [],
    );
    const missing = keys.filter((key) => !targetKeys.has(key));
    if (missing.length > 0) unmatched[field] = missing;
  }
  return unmatched;
}

function unmatchedBlockKeysMessage(unmatched: Readonly<Record<string, readonly string[]>>): string {
  const summary = Object.entries(unmatched)
    .map(([field, keys]) => `${field}: ${keys.join(", ")}`)
    .join("; ");
  return `Picked block keys are not present in the target draft (${summary}). Only blocks already in the target draft can be updated in place; translating missing keys could duplicate existing text.`;
}

function mapRuntimeError(error: { code: string; message: string } | undefined, fallback: string): PluginRouteError {
  const message = error?.message ?? fallback;
  switch (error?.code) {
    case "CONFLICT":
      return PluginRouteError.conflict(message);
    case "NOT_FOUND":
      return PluginRouteError.notFound(message);
    case "FORBIDDEN":
      return PluginRouteError.forbidden(message);
    case "VALIDATION_ERROR":
    case "SCHEMA_ERROR":
    case "BAD_REQUEST":
      return PluginRouteError.badRequest(message);
    case undefined:
    default:
      return PluginRouteError.internal(message);
  }
}

async function recordAiFlag(
  ctx: RouteContext,
  input: {
    collection: string;
    entryId: string;
    locale: string;
    model: string;
    now: Date;
    fields: readonly string[];
    data: Record<string, unknown>;
  },
): Promise<string | null> {
  try {
    const storage = ctx.storage[AI_TRANSLATIONS_COLLECTION];
    if (storage === undefined) throw new Error("AI translation storage is unavailable");
    const previousRaw = await storage.get(input.entryId);
    const previous = isRecord(previousRaw) ? readFieldHashes(previousRaw.fieldHashes) : null;
    const record: AiTranslationRecord = {
      collection: input.collection,
      entryId: input.entryId,
      locale: input.locale,
      model: input.model,
      aiTranslatedAt: input.now.toISOString(),
      fieldHashes: await mergedFieldHashes(input.data, input.fields, previous),
    };
    await storage.put(input.entryId, record);
    invalidateObjectCache(AI_TRANSLATIONS_CACHE_NAMESPACE);
    return null;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    ctx.log.error("[polystella-emdash] could not mark translated entry as AI-translated", { entryId: input.entryId, error: reason });
    return `Saved, but PolyStella could not mark it as AI-translated (${reason}).`;
  }
}
