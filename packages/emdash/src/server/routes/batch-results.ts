import { PluginRouteError, type RouteContext, type StorageCollection } from "emdash";

import {
  addTranslationUsage,
  MAX_BATCH_TRANSLATIONS,
  type BatchJobOutcome,
  type BatchJobSettings,
  type BatchJobView,
  type TranslationUsage,
} from "../../contracts.js";
import { parseStoredJob, parseStoredResult, withUsage, type BatchMessage, type StoredBatchJob } from "../batch.js";
import { readRecord, readString } from "./validators.js";

export function batchStorage(storage: Record<string, StorageCollection | undefined>): {
  jobs: StorageCollection;
  results: StorageCollection;
} {
  const jobs = storage.batch_jobs;
  const results = storage.batch_results;
  if (jobs === undefined || results === undefined) throw PluginRouteError.internal("batch job storage is unavailable");
  return { jobs, results };
}

/** A job lists the settings it always has; its temperature and timeouts still apply but stay out of the listing. */
function listedSettings(settings: BatchJobSettings | null): BatchJobSettings | null {
  if (settings === null) return null;
  const { model, reasoning, maxTokens, instructions } = settings;
  return { model, reasoning, maxTokens, instructions };
}

export async function batchJobView(results: StorageCollection, id: string, job: StoredBatchJob): Promise<BatchJobView> {
  const countOutcome = (outcome: BatchJobOutcome) => results.count({ jobId: id, outcome });
  const [created, updated, skipped, failed] = await Promise.all([
    countOutcome("created"),
    countOutcome("updated"),
    countOutcome("skipped"),
    countOutcome("failed"),
  ]);
  return {
    id,
    collection: job.collection,
    locales: job.locales,
    total: job.total,
    settings: listedSettings(job.settings),
    retryOf: job.retryOf,
    status:
      job.status === "cancelled"
        ? "cancelled"
        : job.listing === null && created + updated + skipped + failed >= job.total
          ? "finished"
          : "running",
    publish: job.publish,
    updateExisting: job.updateExisting,
    createdAt: job.createdAt,
    listing: job.listing !== null,
    truncated: job.truncated,
    entryCount: Array.isArray(job.entryIds) ? job.entryIds.length : job.entryIds,
    counts: { created, updated, skipped, failed },
    ...withUsage(created + updated + skipped + failed === 0 ? undefined : await jobUsage(results, id)),
  };
}

// shortcut: reads every row on each (polled) listing, up to 50 pages for a full job; keep a running total if that gets slow.
async function jobUsage(results: StorageCollection, jobId: string): Promise<TranslationUsage | undefined> {
  let usage: TranslationUsage | undefined;
  let cursor: string | undefined;
  do {
    const page = await results.query({ where: { jobId }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const { data } of page.items) usage = addTranslationUsage(usage, parseStoredResult(data)?.usage);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor !== undefined);
  return usage;
}

export function alreadyStopped(status: BatchJobView["status"]): PluginRouteError {
  return PluginRouteError.conflict(`The job is already ${status}, so there is nothing to cancel.`);
}

export async function updateBatchJobStatus(
  jobs: StorageCollection,
  jobId: string,
  status: StoredBatchJob["status"],
): Promise<StoredBatchJob> {
  const stored = await jobs.getVersioned(jobId);
  const job = stored === null ? null : parseStoredJob(stored.value);
  if (stored === null || job === null) throw PluginRouteError.notFound("batch job not found");
  // Another request may have cancelled it since the caller read it.
  if (job.status === status) throw alreadyStopped(status);
  const next: StoredBatchJob = { ...job, status };
  if (!(await jobs.compareAndSet(jobId, stored.revision, next)).applied) {
    throw PluginRouteError.conflict("The batch job changed. Reload and try again.");
  }
  return next;
}

/**
 * The failed rows, with `redo` the written ones, and the rows a cancel kept from running.
 * With `picked` (keys from `retryRowKey`), only those rows, written ones always redone; skipped ones stay out.
 */
export async function collectRetryMessages(
  results: StorageCollection,
  original: StoredBatchJob,
  jobId: string,
  retryId: string,
  redo: boolean,
  picked: ReadonlySet<string> | undefined,
  messages: BatchMessage[],
): Promise<void> {
  const recorded = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await results.query({ where: { jobId }, limit: 100, ...(cursor === undefined ? {} : { cursor }) });
    for (const { data } of page.items) {
      const row = parseStoredResult(data);
      if (row === null) continue;
      const key = retryRowKey(row);
      recorded.add(key);
      if (picked !== undefined && !picked.has(key)) continue;
      const message = { jobId: retryId, entryId: row.entryId, locale: row.locale };
      if (row.outcome === "failed") messages.push(row.redo === undefined ? message : { ...message, redo: row.redo });
      // Rows recorded before links existed can't say which translation to redo.
      else if ((redo || picked !== undefined) && row.outcome !== "skipped" && row.translation !== null) {
        messages.push({ ...message, redo: row.translation.id });
      }
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor !== undefined);
  // A cancel drops queued messages without a row, so those translations never ran.
  if (picked === undefined && original.status === "cancelled" && Array.isArray(original.entryIds)) {
    for (const entryId of original.entryIds) {
      for (const locale of original.locales) {
        if (!recorded.has(retryRowKey({ entryId, locale }))) messages.push({ jobId: retryId, entryId, locale });
      }
    }
  }
}

function retryRowKey(row: { entryId: string; locale: string }): string {
  return JSON.stringify([row.entryId, row.locale]);
}

export function readRetryRows(value: unknown): Set<string> {
  if (!Array.isArray(value) || value.length === 0) throw PluginRouteError.badRequest("rows must be a non-empty array");
  if (value.length > MAX_BATCH_TRANSLATIONS) throw tooManyBatchTranslations();
  return new Set(
    value.map((item: unknown, index) => {
      const row = readRecord(item, `rows[${index}]`);
      return retryRowKey({
        entryId: readString(row.entryId, `rows[${index}].entryId`),
        locale: readString(row.locale, `rows[${index}].locale`),
      });
    }),
  );
}

export function tooManyBatchTranslations(): PluginRouteError {
  return PluginRouteError.badRequest(
    `a batch job cannot contain more than ${MAX_BATCH_TRANSLATIONS} translations; select fewer entries or locales`,
  );
}

/** Source titles for one page of result rows; a deleted entry falls back to its id. */
export async function sourceTitles(
  ctx: RouteContext,
  collection: string,
  entryIds: readonly string[],
): Promise<Map<string, { title: string; slug: string | null; locale: string | null }>> {
  const unique = [...new Set(entryIds)];
  const items = await Promise.all(unique.map((id) => ctx.content?.get(collection, id) ?? Promise.resolve(null)));
  const titles = new Map<string, { title: string; slug: string | null; locale: string | null }>();
  for (const [index, item] of items.entries()) {
    const id = unique[index];
    if (item === null || id === undefined) continue;
    const title = item.data.title;
    titles.set(id, {
      title: typeof title === "string" && title.trim().length > 0 ? title : (item.slug ?? id),
      slug: item.slug,
      locale: item.locale,
    });
  }
  return titles;
}
