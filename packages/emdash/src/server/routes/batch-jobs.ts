import { emptyTokenUsage } from "@cloudflare/polystella-core";
import {
  PluginRouteError,
  type CollectionSchemaInfo,
  type LogAccess,
  type PluginContentItem,
  type PluginRoute,
  type RouteContext,
  type SettingsAccess,
} from "emdash";

import { AI_TRANSLATIONS_COLLECTION, changedFields, readFieldHashes } from "../../ai-translations.js";
import {
  addTranslationUsage,
  MAX_BATCH_CHECK_ENTRIES,
  MAX_BATCH_TRANSLATIONS,
  MAX_CONTENT_FIELDS,
  MAX_ENTRY_ID_LENGTH,
  type BatchCheckEntry,
  type BatchCheckResponse,
  type BatchJobEntriesResponse,
  type BatchJobOutcome,
  type BatchJobResultsResponse,
  type BatchJobSettings,
  type BatchJobsResponse,
  type BatchJobView,
  type BatchTranslationLink,
  type CollectionPolicy,
  type TranslationUsage,
} from "../../contracts.js";
import {
  batchPartsId,
  batchQueue,
  batchResultId,
  deleteBatchJob,
  deleteExpiredBatchJobs,
  enqueueBatchMessages,
  MAX_BATCH_MESSAGE_CHARACTERS,
  parseStoredJob,
  parseStoredParts,
  parseStoredResult,
  readBatchJob,
  readBatchListMessage,
  readBatchMessage,
  readTranslationLink,
  readTranslationUsage,
  recordBatchResult,
  withUsage,
  type BatchMessage,
  type BatchTranslateResponse,
  type StoredBatchJob,
  type StoredBatchParts,
} from "../batch.js";
import { emitBatchResult, providerCallListener } from "../events.js";
import { localeTag, type PolystellaEmdashOptions } from "../options.js";
import { enabledCollectionPolicy } from "../settings-storage.js";
import {
  applyContentTranslations,
  ContentTranslationInputError,
  planContentTranslation,
  samePageLinksNotice,
  translateContentPart,
  type ContentPlan,
} from "../translate-content.js";
import {
  alreadyStopped,
  batchJobView,
  batchStorage,
  collectRetryMessages,
  readRetryRows,
  sourceTitles,
  tooManyBatchTranslations,
  updateBatchJobStatus,
} from "./batch-results.js";
import { SOURCE_CHANGED, translationFailureMessage } from "./failures.js";
import type { PluginRouteDependencies } from "./provider.js";
import type { TranslateEntryHelpers } from "./translate-entry.js";
import { isRecord, readBoolean, readLocale, readRecord, readString, readStringArray, readText } from "./validators.js";

const RECENT_BATCH_JOBS = 10;
const BATCH_RESULTS_PAGE_SIZE = 50;
const BATCH_LIST_PAGE_SIZE = 100;
// A translation already running when its job was cancelled still saves; its row says so.
const FINISHED_AFTER_CANCEL = "Finished after the job was cancelled.";

/** What the batch job routes share with the other plugin routes, bound to their options and dependencies. */
export interface BatchJobHelpers extends Omit<TranslateEntryHelpers, "translationSettings"> {
  localeTags(): Record<string, string>;
  sourceContentLocale(): string;
  preferredCatalogLocale(): string;
  contentAccess(ctx: RouteContext): NonNullable<RouteContext["content"]>;
  loadTranslationSource(
    ctx: RouteContext,
    collection: string,
    entryId: string,
    targetLocale: string,
    fields: readonly string[],
  ): Promise<{ sourceItem: PluginContentItem; values: Record<string, unknown> }>;
  readJobSettingsInput(value: unknown, env: Record<string, unknown> | undefined, log: LogAccess): Promise<BatchJobSettings | null>;
  translationSettings(
    locale: string,
    settings: SettingsAccess,
    log: LogAccess,
    jobSettings: BatchJobSettings | null,
  ): ReturnType<TranslateEntryHelpers["translationSettings"]>;
  contentNotice(plan: ContentPlan, patch: Record<string, unknown>): string | null;
}

/** The admin's batch job routes and the routes the queue consumer calls for each message. */
export function createBatchJobRoutes(
  options: PolystellaEmdashOptions,
  dependencies: PluginRouteDependencies,
  helpers: BatchJobHelpers,
): Record<string, PluginRoute> {
  const batchFields = (schema: CollectionSchemaInfo, policy: CollectionPolicy): string[] =>
    policy.fields.filter((slug) => helpers.isTranslatableField(schema, policy, slug)).slice(0, MAX_CONTENT_FIELDS);

  return {
    "batch/jobs": {
      permission: "plugins:manage",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const { jobs, results } = batchStorage(ctx.storage);
        try {
          await deleteExpiredBatchJobs(jobs, results, dependencies.now());
        } catch (error) {
          // Cleanup retries on the next listing; it must not hide the jobs.
          ctx.log.warn("PolyStella could not delete expired batch jobs", { error: error instanceof Error ? error.message : String(error) });
        }
        const page = await jobs.query({ orderBy: { createdAt: "desc" }, limit: RECENT_BATCH_JOBS });
        const views = await Promise.all(
          page.items.flatMap(({ id, data }) => {
            const job = parseStoredJob(data);
            return job === null ? [] : [batchJobView(results, id, job)];
          }),
        );
        return {
          queueEnabled: options.batchQueueBinding !== undefined,
          jobs: views,
          localeTags: helpers.localeTags(),
        } satisfies BatchJobsResponse;
      },
    },
    "batch/start": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const collection = readString(input.collection, "collection");
        const locales = [
          ...new Set(
            readStringArray(input.locales, "locales", false).map((locale) =>
              helpers.configuredTargetLocale(helpers.catalogLocale(readLocale(locale, "locales"))),
            ),
          ),
        ];
        const publish = input.publish === undefined ? false : readBoolean(input.publish, "publish");
        const updateExisting = input.updateExisting === undefined ? false : readBoolean(input.updateExisting, "updateExisting");
        const selectedIds = input.entryIds === undefined ? undefined : [...new Set(readStringArray(input.entryIds, "entryIds", false))];
        if (selectedIds?.some((id) => id.length > MAX_ENTRY_ID_LENGTH) === true) {
          throw PluginRouteError.badRequest(`entryIds cannot be longer than ${MAX_ENTRY_ID_LENGTH} characters`);
        }
        await enabledCollectionPolicy(ctx.settings, collection);
        const env = await dependencies.getEnv();
        const queue = batchQueue(options.batchQueueBinding, env);
        const settings = await helpers.readJobSettingsInput(input.settings, env, ctx.log);
        if (selectedIds === undefined) {
          const first = await helpers.contentAccess(ctx).list(collection, { where: { locale: helpers.sourceContentLocale() }, limit: 1 });
          if (first.items.length === 0) throw PluginRouteError.badRequest("the collection has no source entries to translate");
        } else if (selectedIds.length > Math.floor(MAX_BATCH_TRANSLATIONS / locales.length)) {
          throw tooManyBatchTranslations();
        }

        const { jobs, results } = batchStorage(ctx.storage);
        const jobId = crypto.randomUUID();
        const job: StoredBatchJob = {
          collection,
          locales,
          total: (selectedIds?.length ?? 0) * locales.length,
          status: "running",
          publish,
          updateExisting,
          createdAt: dependencies.now().toISOString(),
          createdBy: ctx.user?.id ?? null,
          // A whole collection is listed by the queue, a page at a time, so this request stays small.
          listing: selectedIds === undefined ? { page: 0, cursor: null } : null,
          truncated: false,
          entryIds: selectedIds ?? "all",
          settings,
          retryOf: null,
        };
        await jobs.put(jobId, job);
        await enqueueBatchMessages(
          queue,
          selectedIds === undefined
            ? [{ kind: "list", jobId, page: 0 }]
            : selectedIds.flatMap((entryId) => locales.map((locale) => ({ jobId, entryId, locale }))),
        );
        return batchJobView(results, jobId, job);
      },
    },
    // What a batch job would warn about for each source entry, read without calling the model.
    "batch/check": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const collection = readString(input.collection, "collection");
        const entryIds = [...new Set(readStringArray(input.entryIds, "entryIds", false))];
        if (entryIds.length > MAX_BATCH_CHECK_ENTRIES) {
          throw PluginRouteError.badRequest(`entryIds cannot contain more than ${MAX_BATCH_CHECK_ENTRIES} values`);
        }
        if (entryIds.some((id) => id.length > MAX_ENTRY_ID_LENGTH)) {
          throw PluginRouteError.badRequest(`entryIds cannot be longer than ${MAX_ENTRY_ID_LENGTH} characters`);
        }
        const policy = await enabledCollectionPolicy(ctx.settings, collection);
        const schema = await helpers.collectionSchema(ctx, collection);
        const fields = batchFields(schema, policy);
        if (fields.length === 0) throw PluginRouteError.badRequest("No translatable fields are enabled for this collection.");
        // A source entry's text is the same whichever target it is loaded for.
        const targetLocale = helpers.preferredCatalogLocale();
        const check = async (entryId: string): Promise<BatchCheckEntry> => {
          const fine: BatchCheckEntry = { entryId, problem: null, unlistedBlockTypes: [], notice: null };
          const item = await helpers.contentAccess(ctx).get(collection, entryId);
          if (item === null) return { ...fine, problem: "No entry with this id exists in the collection." };
          if (!helpers.sameContentLocale(item.locale, options.catalogs.defaultLocale)) {
            return { ...fine, problem: "The entry is not in the source locale." };
          }
          try {
            const { values } = await helpers.loadTranslationSource(ctx, collection, entryId, targetLocale, fields);
            const plan = await planContentTranslation({
              values,
              repeaterSubFields: helpers.repeaterSubFields(schema, policy, fields),
              blockFields: options.blockFields,
              blocksFieldSlugs: helpers.blocksFieldSlugs(schema),
            });
            return { ...fine, unlistedBlockTypes: plan.unlistedBlockTypes, notice: samePageLinksNotice(values) };
          } catch (error) {
            // The job would fail just this row for these, so the other entries still get checked.
            const refused = error instanceof PluginRouteError && error.status >= 400 && error.status < 500;
            if (refused || error instanceof ContentTranslationInputError) return { ...fine, problem: error.message };
            throw error;
          }
        };
        return { entries: await Promise.all(entryIds.map(check)) } satisfies BatchCheckResponse;
      },
    },
    "batch/cancel": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const jobId = readString(readRecord(ctx.input, "request body").jobId, "jobId");
        const { jobs, results } = batchStorage(ctx.storage);
        const current = await readBatchJob(jobs, jobId);
        if (current === null) throw PluginRouteError.notFound("batch job not found");
        const view = await batchJobView(results, jobId, current);
        if (view.status !== "running") throw alreadyStopped(view.status);
        await updateBatchJobStatus(jobs, jobId, "cancelled");
        return { ...view, status: "cancelled" } satisfies BatchJobView;
      },
    },
    "batch/retry": {
      permission: "plugins:manage",
      methods: ["POST"],
      // Starts a new job for the failed rows, and with `redo` the translations the job wrote, so each attempt keeps its settings.
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const jobId = readString(input.jobId, "jobId");
        const redo = input.redo === undefined ? false : readBoolean(input.redo, "redo");
        const picked = input.rows === undefined ? undefined : readRetryRows(input.rows);
        const env = await dependencies.getEnv();
        const queue = batchQueue(options.batchQueueBinding, env);
        const settings = await helpers.readJobSettingsInput(input.settings, env, ctx.log);
        const { jobs, results } = batchStorage(ctx.storage);
        const original = await readBatchJob(jobs, jobId);
        if (original === null) throw PluginRouteError.notFound("batch job not found");
        if ((await batchJobView(results, jobId, original)).status === "running") {
          throw PluginRouteError.conflict("Cancel the job before retrying it, or wait for it to finish.");
        }
        const retryId = crypto.randomUUID();
        const messages: BatchMessage[] = [];
        await collectRetryMessages(results, original, jobId, retryId, redo, picked, messages);
        if (picked !== undefined && messages.length === 0) {
          throw PluginRouteError.badRequest("none of the picked translations can be retried");
        }
        if (messages.length === 0 && original.listing === null) throw PluginRouteError.badRequest("this job has nothing to retry");
        // A job cancelled while listing hands the rest of the collection to a whole-job retry.
        const listing = picked === undefined && original.listing !== null ? { page: 0, cursor: original.listing.cursor } : null;
        const job: StoredBatchJob = {
          collection: original.collection,
          locales: original.locales,
          total: messages.length,
          status: "running",
          publish: original.publish,
          updateExisting: original.updateExisting,
          createdAt: dependencies.now().toISOString(),
          createdBy: ctx.user?.id ?? original.createdBy,
          listing,
          truncated: false,
          entryIds: listing === null ? [...new Set(messages.map(({ entryId }) => entryId))] : "all",
          settings,
          retryOf: jobId,
        };
        await jobs.put(retryId, job);
        await enqueueBatchMessages(queue, [
          ...messages,
          ...(job.listing === null ? [] : [{ kind: "list" as const, jobId: retryId, page: 0 }]),
        ]);
        return batchJobView(results, retryId, job);
      },
    },
    // Removes a finished or cancelled job and its result rows from the jobs list. Translations it created stay.
    "batch/delete": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const jobId = readString(readRecord(ctx.input, "request body").jobId, "jobId");
        const { jobs, results } = batchStorage(ctx.storage);
        const job = await readBatchJob(jobs, jobId);
        if (job === null) throw PluginRouteError.notFound("batch job not found");
        const view = await batchJobView(results, jobId, job);
        if (view.status === "running") {
          throw PluginRouteError.conflict("Cancel the job before removing it, or wait for it to finish.");
        }
        await deleteBatchJob(jobs, results, jobId);
        return { deleted: true };
      },
    },
    // Called by the queue consumer: queues one page of a whole-collection job, then the next page.
    "batch/list": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const message = readBatchListMessage(ctx.input);
        if (message === null) throw PluginRouteError.badRequest("invalid batch list message");
        const { jobs } = batchStorage(ctx.storage);
        const queue = batchQueue(options.batchQueueBinding, await dependencies.getEnv());
        const content = helpers.contentAccess(ctx);
        // Retries only when another write (cancel, retry, a duplicate delivery) changed the job meanwhile.
        for (let attempt = 0; attempt < 3; attempt++) {
          const stored = await jobs.getVersioned(message.jobId);
          const job = stored === null ? null : parseStoredJob(stored.value);
          if (stored === null || job === null || job.status === "cancelled" || job.listing === null || message.page < job.listing.page) {
            return { listed: false };
          }
          // The previous page's job update hasn't landed yet; the queue redelivers this message.
          if (message.page > job.listing.page) throw PluginRouteError.conflict("an earlier page of this job is still being listed");
          const { cursor } = job.listing;
          const page = await content.list(job.collection, {
            where: { locale: helpers.sourceContentLocale() },
            limit: BATCH_LIST_PAGE_SIZE,
            ...(cursor === null ? {} : { cursor }),
          });
          const room = Math.max(0, Math.floor((MAX_BATCH_TRANSLATIONS - job.total) / job.locales.length));
          const entries = page.items.slice(0, room);
          const truncated = entries.length < page.items.length;
          const nextCursor = !truncated && page.hasMore && page.cursor !== undefined ? page.cursor : null;
          // Queued before the job update: a duplicate message is harmless, a lost page is not.
          await enqueueBatchMessages(queue, [
            ...entries.flatMap((entry) => job.locales.map((locale) => ({ jobId: message.jobId, entryId: entry.id, locale }))),
            ...(nextCursor === null ? [] : [{ kind: "list" as const, jobId: message.jobId, page: message.page + 1 }]),
          ]);
          const next: StoredBatchJob = {
            ...job,
            total: job.total + entries.length * job.locales.length,
            listing: nextCursor === null ? null : { page: message.page + 1, cursor: nextCursor },
            truncated,
          };
          if ((await jobs.compareAndSet(message.jobId, stored.revision, next)).applied) return { listed: true };
        }
        throw PluginRouteError.conflict("The batch job kept changing while its entries were listed.");
      },
    },
    // Called by the queue consumer through `withEmDashRuntime`; returns the draft to create or the update to save.
    "batch/translate": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const message = readBatchMessage(ctx.input);
        if (message === null) throw PluginRouteError.badRequest("invalid batch message");
        const { jobs, results } = batchStorage(ctx.storage);
        const job = await readBatchJob(jobs, message.jobId);
        if (job === null || job.status === "cancelled" || !job.locales.includes(message.locale)) {
          return { create: null } satisfies BatchTranslateResponse;
        }
        const previous = parseStoredResult(await results.get(batchResultId(message)));
        if (previous !== null && previous.outcome !== "failed") return { create: null } satisfies BatchTranslateResponse;

        // Earlier parts' calls come from the parts row; this message's calls are added as they run.
        let earlierUsage: TranslationUsage | undefined;
        const callUsage: TranslationUsage = emptyTokenUsage();
        const entryUsage = () => addTranslationUsage(earlierUsage, callUsage.calls === 0 ? undefined : callUsage);
        const record = async (
          outcome: BatchJobOutcome,
          detail: string | null,
          translation: BatchTranslationLink | null = null,
        ): Promise<BatchTranslateResponse> => {
          await recordBatchResult(results, message, outcome, detail, dependencies.now(), translation, entryUsage());
          emitBatchResult(ctx.log, message, job.collection, outcome);
          return { create: null };
        };
        try {
          const collection = job.collection;
          const policy = await enabledCollectionPolicy(ctx.settings, collection);
          const schema = await helpers.collectionSchema(ctx, collection);
          const fields = batchFields(schema, policy);
          if (fields.length === 0) return await record("failed", "No translatable fields are enabled for this collection.");
          const part = message.part ?? 0;
          const stored = part > 0 ? parseStoredParts(await results.get(batchPartsId(message))) : null;
          // A redelivered message for a part that already ran has nothing left to do.
          if (stored !== null && stored.part !== part) return { create: null } satisfies BatchTranslateResponse;
          earlierUsage = stored?.usage;
          const rev = part > 0 ? stored?.rev : message.rev;
          // EmDash's getTranslations throws a bare error for an unknown id, which would only surface as a diagnostic id.
          const siblings = await ctx.content?.getTranslations?.(collection, message.entryId).catch(async (error: unknown) => {
            if ((await ctx.content?.get(collection, message.entryId)) === null) return null;
            throw error;
          });
          if (siblings === null) {
            if (part > 0) await results.delete(batchPartsId(message));
            return await record("failed", "No entry with this id exists in the collection.");
          }
          const existing = siblings?.translations.find((sibling) => helpers.sameContentLocale(sibling.locale, message.locale));
          const existingLink: BatchTranslationLink | null =
            existing === undefined
              ? null
              : {
                  id: existing.id,
                  locale: existing.locale ?? helpers.contentLocale(message.locale),
                  slug: existing.slug,
                  published: existing.status === "published",
                };
          if (message.redo !== undefined) {
            if (existingLink?.id !== message.redo) {
              if (part > 0) await results.delete(batchPartsId(message));
              return await record("skipped", "The translation this job created no longer exists, so it was not redone.", existingLink);
            }
            if (part > 0 && stored?.rev === undefined) return await record("failed", SOURCE_CHANGED);
            if (rev === undefined) {
              return {
                create: null,
                readRevision: { collection, id: existingLink.id, locale: existingLink.locale },
              } satisfies BatchTranslateResponse;
            }
            // Checked after the consumer read `_rev` and on every part: an earlier edit shows here, a later one conflicts on save.
            const problem = await redoProblem(ctx, helpers, collection, message.redo);
            if (problem !== null) {
              if (part > 0) await results.delete(batchPartsId(message));
              return await record("skipped", problem, existingLink);
            }
          } else if (existingLink !== null) {
            if (job.updateExisting && part > 0 && stored === null) return await record("failed", SOURCE_CHANGED);
            // A translation that appeared after part 0 of a create was made by someone else, so it is left alone.
            if (!job.updateExisting || (part > 0 && rev === undefined)) {
              if (part > 0) await results.delete(batchPartsId(message));
              return await record("skipped", "A translation already exists.", existingLink);
            }
            if (rev === undefined) {
              return {
                create: null,
                readRevision: { collection, id: existingLink.id, locale: existingLink.locale },
              } satisfies BatchTranslateResponse;
            }
          }
          const { sourceItem, values } = await helpers.loadTranslationSource(ctx, collection, message.entryId, message.locale, fields);
          if (sourceItem.id !== message.entryId) return await record("failed", "The entry is not in the source locale.");
          const plan = await planContentTranslation({
            values,
            repeaterSubFields: helpers.repeaterSubFields(schema, policy, fields),
            blockFields: options.blockFields,
            blocksFieldSlugs: helpers.blocksFieldSlugs(schema),
          });
          const translations = new Map<string, string>();
          if (part > 0) {
            if (stored === null || stored.fingerprint !== plan.fingerprint || part >= plan.parts.length) {
              await results.delete(batchPartsId(message));
              return await record("failed", SOURCE_CHANGED);
            }
            for (const [id, text] of Object.entries(stored.translations)) translations.set(id, text);
          }
          const settings = await helpers.translationSettings(message.locale, ctx.settings, ctx.log, job.settings);
          const result = await translateContentPart(plan, part, {
            translator: settings.translator,
            glossary: settings.glossary,
            matchInflections: settings.matchInflections,
            inflectionRules: settings.inflectionRules,
            sourceLocale: localeTag(options, options.catalogs.defaultLocale),
            targetLocale: localeTag(options, message.locale),
            ...(settings.promptInstruction === undefined ? {} : { promptInstruction: settings.promptInstruction }),
            onBatchAttempt: providerCallListener(ctx.log, {
              surface: "batch",
              locale: message.locale,
              jobId: message.jobId,
              price: settings.price,
              usage: callUsage,
            }),
            logger: ctx.log,
            signal: ctx.request.signal,
          });
          for (const [id, text] of result.translations) translations.set(id, text);
          if (part + 1 < plan.parts.length) {
            const { jobId, entryId, locale, redo: redoId } = message;
            const next: StoredBatchParts = {
              jobId,
              entryId,
              locale,
              part: part + 1,
              fingerprint: plan.fingerprint,
              translations: Object.fromEntries(translations),
              ...(existingLink === null || rev === undefined ? {} : { rev }),
              ...withUsage(entryUsage()),
            };
            await results.put(batchPartsId(message), next);
            await enqueueBatchMessages(batchQueue(options.batchQueueBinding, await dependencies.getEnv()), [
              { jobId, entryId, locale, part: part + 1, ...(redoId === undefined ? {} : { redo: redoId }) },
            ]);
            return { create: null } satisfies BatchTranslateResponse;
          }
          const patch = applyContentTranslations(plan, translations);
          if (part > 0) await results.delete(batchPartsId(message));
          const notice = helpers.contentNotice(plan, patch);
          if (existingLink !== null && rev !== undefined) {
            return {
              create: null,
              update: { collection, id: existingLink.id, locale: existingLink.locale, data: patch, _rev: rev, translation: existingLink },
              publish: job.publish,
              ...(notice === null ? {} : { notice }),
              ...withUsage(entryUsage()),
            } satisfies BatchTranslateResponse;
          }
          return {
            create: {
              collection,
              data: { ...sourceItem.data, ...patch },
              slug: sourceItem.slug,
              locale: helpers.contentLocale(message.locale),
              translationOf: sourceItem.id,
              ...(job.createdBy === null ? {} : { authorId: job.createdBy }),
            },
            publish: job.publish,
            ...(notice === null ? {} : { notice }),
            ...withUsage(entryUsage()),
          } satisfies BatchTranslateResponse;
        } catch (error) {
          const failure = batchFailureMessage(error, ctx.log);
          await results.delete(batchPartsId(message));
          return await record("failed", failure);
        }
      },
    },
    // Called by the queue consumer once it has saved (or failed to save) the translation.
    "batch/record": {
      permission: "plugins:manage",
      methods: ["POST"],
      async handler(ctx) {
        const input = readRecord(ctx.input, "request body");
        const message = readBatchMessage(input);
        if (message === null) throw PluginRouteError.badRequest("invalid batch message");
        const outcome = input.outcome;
        if (outcome !== "created" && outcome !== "updated" && outcome !== "skipped" && outcome !== "failed") {
          throw PluginRouteError.badRequest("outcome must be created, updated, skipped, or failed");
        }
        const detail = input.message === null ? null : readText(input.message, "message", MAX_BATCH_MESSAGE_CHARACTERS);
        const translation = input.translation === undefined || input.translation === null ? null : readTranslationLink(input.translation);
        if (input.translation !== undefined && input.translation !== null && translation === null) {
          throw PluginRouteError.badRequest("translation must have id, locale, slug, and published");
        }
        const usage = readTranslationUsage(input.usage);
        // Rejecting the row would leave the job running forever; the outcome matters more than the tooltip.
        if (input.usage !== undefined && usage === undefined)
          ctx.log.warn("PolyStella dropped malformed batch usage", { jobId: message.jobId });
        const { jobs, results } = batchStorage(ctx.storage);
        // A message still in flight when its job was removed must not leave a row nothing lists.
        const job = await readBatchJob(jobs, message.jobId);
        if (job === null) return { recorded: false };
        // A duplicate delivery hits a conflict after the first copy saved; the saved row stays.
        const previous = parseStoredResult(await results.get(batchResultId(message)));
        if (outcome === "skipped" && (previous?.outcome === "created" || previous?.outcome === "updated")) return { recorded: false };
        const note = job.status === "cancelled" && outcome !== "skipped" ? FINISHED_AFTER_CANCEL : null;
        const recordedDetail = note === null ? detail : detail === null ? note : `${note} ${detail}`;
        await recordBatchResult(results, message, outcome, recordedDetail, dependencies.now(), translation, usage);
        emitBatchResult(ctx.log, message, job.collection, outcome);
        return { recorded: true };
      },
    },
    "batch/results": {
      permission: "plugins:manage",
      methods: ["GET", "POST"],
      async handler(ctx) {
        const query = readRecord(ctx.input, "query");
        const jobId = readString(query.jobId, "jobId");
        const cursor = query.cursor === undefined ? undefined : readString(query.cursor, "cursor");
        const outcome = query.outcome;
        if (outcome !== undefined && outcome !== "created" && outcome !== "updated" && outcome !== "skipped" && outcome !== "failed") {
          throw PluginRouteError.badRequest("outcome must be created, updated, skipped, or failed");
        }
        const { jobs, results } = batchStorage(ctx.storage);
        const job = await readBatchJob(jobs, jobId);
        if (job === null) throw PluginRouteError.notFound("batch job not found");
        const page = await results.query({
          where: { jobId, ...(outcome === undefined ? {} : { outcome }) },
          limit: BATCH_RESULTS_PAGE_SIZE,
          ...(cursor === undefined ? {} : { cursor }),
        });
        const rows = page.items.flatMap(({ data }) => {
          const row = parseStoredResult(data);
          return row === null ? [] : [row];
        });
        const titles = await sourceTitles(
          ctx,
          job.collection,
          rows.map(({ entryId }) => entryId),
        );
        return {
          results: rows.map((row) => {
            const source = titles.get(row.entryId);
            return {
              entryId: row.entryId,
              title: source?.title ?? row.entryId,
              sourceSlug: source?.slug ?? null,
              locale: row.locale,
              outcome: row.outcome,
              message: row.message,
              translation: row.translation,
              ...withUsage(row.usage),
            };
          }),
          nextCursor: page.hasMore && page.cursor !== undefined ? page.cursor : null,
        } satisfies BatchJobResultsResponse;
      },
    },
    // The entries a selected-entries job was started for, a page at a time.
    "batch/entries": {
      permission: "plugins:manage",
      methods: ["GET"],
      async handler(ctx) {
        const query = readRecord(ctx.input, "query");
        const jobId = readString(query.jobId, "jobId");
        const offset = query.cursor === undefined ? 0 : Number(readString(query.cursor, "cursor"));
        if (!Number.isSafeInteger(offset) || offset < 0) throw PluginRouteError.badRequest("cursor is invalid");
        const job = await readBatchJob(batchStorage(ctx.storage).jobs, jobId);
        if (job === null) throw PluginRouteError.notFound("batch job not found");
        const ids = Array.isArray(job.entryIds) ? job.entryIds.slice(offset, offset + BATCH_RESULTS_PAGE_SIZE) : [];
        const titles = await sourceTitles(ctx, job.collection, ids);
        const next = offset + ids.length;
        return {
          entries: ids.map((id) => {
            const source = titles.get(id);
            return {
              id,
              title: source?.title ?? id,
              slug: source?.slug ?? null,
              locale: source?.locale ?? null,
              deleted: source === undefined,
            };
          }),
          nextCursor: Array.isArray(job.entryIds) && next < job.entryIds.length ? String(next) : null,
        } satisfies BatchJobEntriesResponse;
      },
    },
  };
}

/** Why a retry must leave a translation an earlier job wrote alone: published, scheduled, or edited since; `null` to redo it. */
async function redoProblem(ctx: RouteContext, helpers: BatchJobHelpers, collection: string, translationId: string): Promise<string | null> {
  const item = await helpers.contentAccess(ctx).get(collection, translationId);
  if (item === null) return "The translation this job created no longer exists, so it was not redone.";
  if (item.status !== "draft") return "The translation is published or scheduled, so it was not redone.";
  const record = await ctx.storage[AI_TRANSLATIONS_COLLECTION]?.get(translationId);
  const hashes = readFieldHashes(isRecord(record) ? record.fieldHashes : undefined);
  const data = hashes === null ? null : await helpers.savedEntryData(ctx, collection, item);
  if (hashes === null || data === null) return "PolyStella can't tell whether the translation was edited, so it was not redone.";
  if ((await changedFields(data, hashes)).length > 0) return "The translation was edited after PolyStella wrote it, so it was not redone.";
  return null;
}

function batchFailureMessage(error: unknown, log: LogAccess): string {
  if (error instanceof PluginRouteError || error instanceof ContentTranslationInputError) return error.message;
  // Rethrows aborts, so the queue retries the message.
  return translationFailureMessage(error, log, "batch");
}
