import { z } from "zod";

import {
  MAX_BATCH_CHECK_ENTRIES,
  MAX_BATCH_TRANSLATIONS,
  MAX_CONTENT_FIELDS,
  MAX_ENTRY_ID_LENGTH,
  MAX_JOB_INSTRUCTION_CHARACTERS,
  MAX_LOCALE_LENGTH,
  MAX_MAX_TOKENS,
  MAX_PICKED_BLOCKS,
  MAX_TEMPERATURE,
  MAX_TIMEOUT_MS,
  MAX_SANDBOX_CHARACTERS,
  MIN_MAX_TOKENS,
  MIN_TIMEOUT_MS,
  TRANSLATE_ENTRY_ACTIONS,
} from "./contracts.js";

const MAX_COLLECTION_LENGTH = 63;

const collectionSlug = z.string().min(1).max(MAX_COLLECTION_LENGTH).describe("Collection slug, for example posts");
const catalogLocaleCode = z
  .string()
  .min(1)
  .max(MAX_LOCALE_LENGTH)
  .describe("A configured catalog locale code such as fr-FR; never the source locale");
const jobId = z.string().min(1).max(MAX_ENTRY_ID_LENGTH).describe("Batch job id from batch_jobs");
const entryIds = z
  .array(z.string().min(1).max(MAX_ENTRY_ID_LENGTH))
  .min(1)
  .max(MAX_BATCH_TRANSLATIONS)
  .describe("Source entry ids to translate; leave out to translate the whole collection");
const batchOutcome = z.enum(["created", "updated", "skipped", "failed"]);
const translateEntryAction = z.enum(TRANSLATE_ENTRY_ACTIONS);

const timeoutMs = z.number().int().min(MIN_TIMEOUT_MS).max(MAX_TIMEOUT_MS).nullable().optional();

const jobSettingsInput = z
  .object({
    model: z.string().min(1).nullable().optional().describe("A deployment-allowed model; null keeps the Translation settings choice"),
    reasoning: z.string().min(1).nullable().optional(),
    maxTokens: z.number().int().min(MIN_MAX_TOKENS).max(MAX_MAX_TOKENS).nullable().optional(),
    temperature: z
      .number()
      .min(0)
      .max(MAX_TEMPERATURE)
      .nullable()
      .optional()
      .describe("Sampling temperature; null keeps the Translation settings choice"),
    timeoutMs: timeoutMs.describe("Milliseconds to wait for one model reply"),
    firstTokenTimeoutMs: timeoutMs.describe("Milliseconds a streamed reply may send no first token"),
    idleTimeoutMs: timeoutMs.describe("Milliseconds a streamed reply may go quiet between tokens"),
    instructions: z.string().max(MAX_JOB_INSTRUCTION_CHARACTERS).optional().describe("Added after the configured translation instructions"),
  })
  .describe("This job's changes to Translation settings; administrators only");

const usage = z.object({
  calls: z.number(),
  inputTokens: z.number(),
  cachedInputTokens: z.number(),
  outputTokens: z.number(),
  reasoningTokens: z.number(),
  unreportedCalls: z.number(),
  estimatedCostUsd: z.number().optional(),
});
const localeTags = z.record(z.string(), z.string());

const batchJobView = z.object({
  id: z.string(),
  collection: z.string(),
  locales: z.array(z.string()),
  total: z.number(),
  settings: z
    .object({ model: z.string().nullable(), reasoning: z.string().nullable(), maxTokens: z.number().nullable(), instructions: z.string() })
    .nullable(),
  retryOf: z.string().nullable(),
  status: z.enum(["running", "cancelled", "finished"]),
  createdAt: z.string(),
  publish: z.boolean(),
  updateExisting: z.boolean(),
  listing: z.boolean(),
  truncated: z.boolean(),
  entryCount: z.union([z.number(), z.literal("all")]).nullable(),
  counts: z.object({ created: z.number(), updated: z.number(), skipped: z.number(), failed: z.number() }),
  usage: usage.optional(),
});
const batchJobsResponse = z.object({ queueEnabled: z.boolean(), jobs: z.array(batchJobView), localeTags });
const batchJobResultsResponse = z.object({
  results: z.array(
    z.object({
      entryId: z.string(),
      title: z.string(),
      sourceSlug: z.string().nullable(),
      locale: z.string(),
      outcome: batchOutcome,
      message: z.string().nullable(),
      translation: z.object({ id: z.string(), locale: z.string(), slug: z.string().nullable(), published: z.boolean() }).nullable(),
      usage: usage.optional(),
    }),
  ),
  nextCursor: z.string().nullable(),
});
const catalogViewResponse = z.object({
  defaultLocale: z.string(),
  locale: z.string(),
  locales: z.array(z.object({ locale: z.string(), filePath: z.string(), runtimeEnabled: z.boolean() })),
  groups: z.array(z.object({ key: z.string(), title: z.string().nullable() })),
  entries: z.array(
    z.object({
      key: z.string(),
      source: z.string().nullable(),
      deployed: z.string().nullable(),
      override: z.string().nullable(),
      state: z.enum(["active", "synced", "missing"]).nullable(),
    }),
  ),
  messageSyntax: z.enum(["polystella", "icu"]),
  localeTags,
});
export const CATALOG_STATUS_FILTERS = ["untranslated", "overridden"] as const;
export type CatalogStatusFilter = (typeof CATALOG_STATUS_FILTERS)[number];
export const CATALOG_STATUS_PAGE_SIZE = 100;
export const MAX_CATALOG_STATUS_PAGE_SIZE = 500;

const catalogStatusResponse = catalogViewResponse
  .pick({ defaultLocale: true, locale: true, messageSyntax: true, groups: true, entries: true })
  .extend({
    counts: z.object({
      keys: z.number(),
      untranslated: z.number().describe("Keys with source text but no deployed text or override"),
      overridden: z.number(),
      matching: z.number().describe("Keys that match the filters, across every page"),
    }),
    nextCursor: z.string().nullable(),
  });
const batchCheckResponse = z.object({
  entries: z.array(
    z.object({
      entryId: z.string(),
      problem: z.string().nullable().describe("Why the job would fail this entry; null when it can be translated"),
      unlistedBlockTypes: z.array(z.string()).describe("Custom block types the job would copy untranslated"),
      notice: z.string().nullable().describe("Something to check by hand after translating, such as same-page links"),
    }),
  ),
});
const catalogExportResponse = z.object({ filePath: z.string(), filename: z.string(), json: z.string() });
const collectionPolicyResponse = z.object({
  enabled: z.boolean(),
  sourceLocale: z.string().nullable(),
  targetLocales: z.array(z.object({ locale: z.string(), code: z.string() })),
  fields: z.array(z.string()),
  subFields: z.record(z.string(), z.array(z.string())),
  translateSeoWhenPublished: z.boolean(),
  localeTags,
});
const sandboxResponse = z.object({
  translation: z.string().nullable(),
  error: z.string().optional(),
  usage: usage.optional(),
  debug: z.unknown().optional(),
});
const contentBlockSummary = z.object({
  key: z.string(),
  type: z.string(),
  style: z.string().optional().describe('Portable Text block style such as "h2" or "normal"'),
  preview: z.string(),
  isNew: z.boolean(),
});
const translateEntryTarget = z.object({
  exists: z.boolean(),
  id: z.string().nullable(),
  locale: z.string(),
  status: z.string().nullable(),
});
const translateEntryResponse = z.object({
  outcome: z.enum(["checked", "created", "updated"]),
  target: translateEntryTarget.optional(),
  fits: z.boolean().optional(),
  partCount: z.number().int().nonnegative().optional(),
  tooLarge: z.string().optional(),
  blocks: z.record(z.string(), z.array(contentBlockSummary)).optional(),
  unmatchedBlockKeys: z.record(z.string(), z.array(z.string())).optional(),
  misalignedBlockFields: z.array(z.string()).optional(),
  translation: z.object({ id: z.string(), locale: z.string(), slug: z.string().nullable(), published: z.boolean() }).optional(),
  fieldsWritten: z.array(z.string()).optional(),
  unlistedBlockTypes: z.array(z.string()).optional(),
  notice: z.string().nullable().optional(),
  warnings: z.array(z.string()).optional(),
  usage: usage.optional(),
});

/** What every operation can be called with, over REST and (narrowed) over MCP. */
export const inputs = {
  none: z.object({}),
  batchResults: z.object({
    jobId,
    outcome: batchOutcome.optional().describe("Only rows with this outcome"),
    cursor: z.string().min(1).optional().describe("nextCursor of the previous page"),
  }),
  batchStart: z.object({
    collection: collectionSlug,
    locales: z.array(catalogLocaleCode).min(1).describe("Target locales"),
    entryIds: entryIds.optional(),
    publish: z.boolean().optional().describe("Publish each translation as soon as it is saved; default false (drafts)"),
    updateExisting: z.boolean().optional().describe("Retranslate entries that already have a translation; default false (skipped)"),
    settings: jobSettingsInput.nullable().optional(),
  }),
  batchCheck: z.object({
    collection: collectionSlug,
    entryIds: entryIds.max(MAX_BATCH_CHECK_ENTRIES).describe("Source entry ids to check"),
  }),
  batchJob: z.object({ jobId }),
  batchRetry: z.object({
    jobId,
    redo: z.boolean().optional().describe("Also redo translations this job wrote, if they are still unedited drafts"),
    rows: z
      .array(z.object({ entryId: z.string().min(1), locale: z.string().min(1) }))
      .min(1)
      .max(MAX_BATCH_TRANSLATIONS)
      .optional()
      .describe("Retry only these rows"),
    settings: jobSettingsInput.nullable().optional(),
  }),
  catalog: z.object({ locale: catalogLocaleCode.optional().describe("Defaults to the first target locale") }),
  catalogStatus: z.object({
    locale: catalogLocaleCode,
    only: z.enum(CATALOG_STATUS_FILTERS).optional().describe("Only keys with no translation yet, or only keys with an override"),
    group: z.string().min(1).optional().describe("Only keys of this group, the key's first segment"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(MAX_CATALOG_STATUS_PAGE_SIZE)
      .optional()
      .describe(`Keys per page; default ${CATALOG_STATUS_PAGE_SIZE}`),
    cursor: z.string().min(1).optional().describe("nextCursor of the previous page"),
  }),
  catalogExport: z.object({ locale: catalogLocaleCode }),
  policy: z.object({ collection: collectionSlug }),
  sandbox: z.object({
    text: z.string().min(1).max(MAX_SANDBOX_CHARACTERS).describe("Text in the source locale"),
    targetLocale: catalogLocaleCode,
    model: z.string().min(1).describe("A model the deployment allows"),
    instructions: z.string().max(MAX_JOB_INSTRUCTION_CHARACTERS).optional(),
  }),
  translateEntry: z.object({
    collection: collectionSlug,
    sourceEntryId: z.string().min(1).max(MAX_ENTRY_ID_LENGTH).describe("Source-locale entry id to translate"),
    targetLocale: catalogLocaleCode,
    fields: z
      .array(z.string().min(1).max(MAX_COLLECTION_LENGTH))
      .min(1)
      .max(MAX_CONTENT_FIELDS)
      .describe('Policy-enabled fields to translate, plus optional "seo.title" / "seo.description"'),
    blocks: z
      .record(
        z.string().min(1).max(MAX_COLLECTION_LENGTH),
        z.array(z.string().min(1).max(MAX_ENTRY_ID_LENGTH)).min(1).max(MAX_PICKED_BLOCKS),
      )
      .optional()
      .describe(
        "For check or updateDraft: Portable Text or blocks field slug to top-level block _keys to translate; unpicked blocks stay as they are",
      ),
    action: translateEntryAction
      .optional()
      .describe('What to do: "check" (dry-run, no model call), "createDraft" (default), or "updateDraft"'),
    publish: z.boolean().optional().describe("Publish the saved translation as soon as it is written; default false (draft)"),
  }),
};

export const outputs = {
  batchJobs: batchJobsResponse,
  batchJob: batchJobView,
  batchResults: batchJobResultsResponse,
  batchCheck: batchCheckResponse,
  catalog: catalogViewResponse,
  catalogStatus: catalogStatusResponse,
  catalogExport: catalogExportResponse,
  policy: collectionPolicyResponse,
  sandbox: sandboxResponse,
  translateEntry: translateEntryResponse,
};

interface RestOperation {
  /** Route name under `/_emdash/api/plugins/polystella/`. */
  route: string;
  summary: string;
  /** The EmDash role the caller's token user needs. */
  role: "Administrator" | "Editor";
  /** Safe to repeat: the route also answers `GET`, with the input as a query string. */
  readOnly?: true;
  input: z.ZodType;
  output: z.ZodType;
}

/** The documented REST contract. Every operation is a `POST` with a JSON body; the read-only ones also answer `GET` with a query string. */
export const REST_OPERATIONS = {
  listBatchJobs: {
    route: "batch/jobs",
    summary: "List the ten most recent batch translation jobs with their progress",
    role: "Administrator",
    readOnly: true,
    input: inputs.none,
    output: outputs.batchJobs,
  },
  listBatchResults: {
    route: "batch/results",
    summary: "List one page of a batch job's per-entry results",
    role: "Administrator",
    readOnly: true,
    input: inputs.batchResults,
    output: outputs.batchResults,
  },
  startBatchJob: {
    route: "batch/start",
    summary: "Queue a batch translation job for a collection",
    role: "Administrator",
    input: inputs.batchStart,
    output: outputs.batchJob,
  },
  checkBatchEntries: {
    route: "batch/check",
    summary: "Report what a batch job would warn about for each source entry, without calling the model",
    role: "Administrator",
    input: inputs.batchCheck,
    output: outputs.batchCheck,
  },
  cancelBatchJob: {
    route: "batch/cancel",
    summary: "Cancel a running batch job",
    role: "Administrator",
    input: inputs.batchJob,
    output: outputs.batchJob,
  },
  retryBatchJob: {
    route: "batch/retry",
    summary: "Start a new job for the failed rows of a finished or cancelled job",
    role: "Administrator",
    input: inputs.batchRetry,
    output: outputs.batchJob,
  },
  getCatalog: {
    route: "catalog",
    summary: "Show one locale's UI-string catalog against the source and its overrides",
    role: "Administrator",
    readOnly: true,
    input: inputs.catalog,
    output: outputs.catalog,
  },
  exportCatalog: {
    route: "catalog/export",
    summary: "Export a locale's catalog as the deterministic JSON file to commit",
    role: "Administrator",
    readOnly: true,
    input: inputs.catalogExport,
    output: outputs.catalogExport,
  },
  getCollectionPolicy: {
    route: "policy",
    summary: "Show whether a collection is enabled for translation, and which fields",
    role: "Editor",
    readOnly: true,
    input: inputs.policy,
    output: outputs.policy,
  },
  translateText: {
    route: "translation-sandbox",
    summary: "Translate free text from the source locale; nothing is saved",
    role: "Administrator",
    input: inputs.sandbox,
    output: outputs.sandbox,
  },
  translateEntry: {
    route: "translate-entry",
    summary: "Check, create, update, or publish one entry's translation, optionally for picked blocks or SEO",
    role: "Administrator",
    input: inputs.translateEntry,
    output: outputs.translateEntry,
  },
} satisfies Record<string, RestOperation>;

export type BatchStartInput = z.input<typeof inputs.batchStart>;
export type BatchResultsInput = z.input<typeof inputs.batchResults>;
export type BatchRetryInput = z.input<typeof inputs.batchRetry>;
export type BatchCheckInput = z.input<typeof inputs.batchCheck>;
export type CatalogInput = z.input<typeof inputs.catalog>;
export type SandboxInput = z.input<typeof inputs.sandbox>;
export type TranslateEntryInput = z.input<typeof inputs.translateEntry>;
