import type { Glossary, TokenUsage } from "@cloudflare/polystella-core";

export const POLYSTELLA_PLUGIN_ID = "polystella";
export const POLYSTELLA_API_BASE = "/_emdash/api/plugins/polystella";
export const MAX_CONTENT_FIELDS = 25;
export const MAX_PICKED_BLOCKS = 500;
export const MAX_CHECK_BLOCKS = 200;
export const MAX_SYNC_TRANSLATE_PARTS = 4;
export const SYNC_TRANSLATE_TIMEOUT_MS = 120_000;
export const MAX_CATALOG_KEYS = 100;
export const MAX_COLLECTION_POLICY_FIELDS = 100;
export const MAX_SANDBOX_CHARACTERS = 30_000;
export const USE_CODE_DEFAULT_MODEL = "__polystella_code_default__";
export const MIN_MAX_TOKENS = 256;
export const MAX_MAX_TOKENS = 131_072;
export const DEFAULT_MAX_TOKENS = 8192;
export const DEFAULT_TIMEOUT_MS = 200_000;
// Core's defaults for a streamed reply, shown as what an empty field means.
export const DEFAULT_FIRST_TOKEN_TIMEOUT_MS = 60_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_TEMPERATURE = 2;
export const MAX_LOCALE_LENGTH = 64;
export const EMDASH_LOCALE_PATTERN = /^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i;
export const MAX_ENTRY_ID_LENGTH = 128;

export type CustomizationMode = "default" | "append" | "replace";
export const CUSTOMIZATION_MODES: readonly CustomizationMode[] = ["default", "append", "replace"];

export function isCustomizationMode(value: unknown): value is CustomizationMode {
  return typeof value === "string" && (CUSTOMIZATION_MODES as readonly string[]).includes(value);
}

export interface CollectionPolicy {
  fields: string[];
  /** Repeater field slug → the subfields PolyStella translates. Other subfields are copied from the source row. */
  subFields?: Record<string, string[]> | undefined;
}

/** For responses the admin names locales from: lowercased catalog code or content locale → the BCP 47 tag `localeTags` maps it to. */
interface WithLocaleTags {
  localeTags: Record<string, string>;
}

export interface CollectionSettingsResponse extends WithLocaleTags {
  defaultLocale: string;
  locales: string[];
  policies: Record<string, CollectionPolicy>;
  /** Host revision of the stored policies; send it back on PUT. `null` when nothing is stored. */
  revision: string | null;
}

export interface CollectionPolicyResponse extends WithLocaleTags {
  enabled: boolean;
  sourceLocale: string | null;
  /** `locale` is how EmDash stores new content (Astro path); older rows may use the catalog `code`. */
  targetLocales: Array<{ locale: string; code: string }>;
  fields: string[];
  subFields: Record<string, string[]>;
  /** Whether the panel may translate `seo.title` and `seo.description` on a published entry. */
  translateSeoWhenPublished: boolean;
}

/** EmDash editor-draft keys for an entry's SEO text. Not collection fields, so not part of a collection policy. */
const SEO_FIELDS = ["seo.title", "seo.description"] as const;
type SeoField = (typeof SEO_FIELDS)[number];

export function isSeoField(field: string): field is SeoField {
  return (SEO_FIELDS as readonly string[]).includes(field);
}

export interface TranslationLocaleSettings {
  locale: string;
  /** The code fallback for this locale, used when neither it nor the settings pick a model. */
  defaultModel: string;
  model: string | null;
  /** Thinking effort for the overridden model; `null` uses the model's default. */
  reasoning: string | null;
  /** Thinking the code sets for `defaultModel`, from `models.defaults` / `models.params`; `null` when unset. */
  defaultReasoning: string | null;
  /** The code-defined glossary; `null` when the code sets none for this locale. */
  defaultGlossary: Glossary | null;
  /** The code glossary's text: its YAML file as written, else the parsed glossary as JSON. */
  defaultGlossarySource: { format: "yaml" | "json"; text: string } | null;
  glossaryMode: CustomizationMode;
  glossaryText: string;
}

export interface ModelReasoningResponse {
  /** Efforts the model accepts (`"none"` turns thinking off); `null` when it has no switch. */
  efforts: string[] | null;
  /** Set when the Workers AI catalog couldn't be read. */
  error?: string | undefined;
}

export interface AiTranslationStatus {
  aiTranslated: boolean;
  aiTranslatedAt: string | null;
  model: string | null;
  /** AI-written fields changed since the flag was set or last kept; `null` when that can't be checked. */
  editedFields: string[] | null;
}

export interface TranslationSettingsResponse extends WithLocaleTags {
  defaultLocale: string;
  /** Host revision of the stored settings; send it back on PUT. `null` when nothing is stored. */
  revision: string | null;
  debugEnabled: boolean;
  /** Administrator override for the model's output token limit; `null` uses `defaultMaxTokens`. */
  maxTokens: number | null;
  /** From deployment configuration (`provider.maxTokens`) or PolyStella's built-in default. */
  defaultMaxTokens: number;
  /** Administrator override for the sampling temperature; `null` uses `defaultTemperature`. */
  temperature: number | null;
  /** Administrator override for how long to wait for one model reply, in milliseconds; `null` uses `defaultTimeoutMs`. */
  timeoutMs: number | null;
  /** Administrator override for how long a streamed reply may send no first token; `null` uses `defaultFirstTokenTimeoutMs`. */
  firstTokenTimeoutMs: number | null;
  /** Administrator override for how long a streamed reply may go quiet between tokens; `null` uses `defaultIdleTimeoutMs`. */
  idleTimeoutMs: number | null;
  /** From `provider.temperature`; `null` leaves the temperature to the model. */
  defaultTemperature: number | null;
  /** From `provider.timeoutMs` or PolyStella's built-in default. */
  defaultTimeoutMs: number;
  /** From `provider.firstTokenTimeoutMs` or PolyStella's built-in default. */
  defaultFirstTokenTimeoutMs: number;
  /** From `provider.idleTimeoutMs` or PolyStella's built-in default. */
  defaultIdleTimeoutMs: number;
  /** Highest value each setting accepts here or in a job: the deployment's `provider.limits`, else PolyStella's ceiling. */
  limits: ModelSettingLimits;
  /** Off by default: edited AI text keeps its flag until an editor keeps or removes it in the panel. */
  clearAiFlagOnEdit: boolean;
  /** Off by default: SEO text is translated only on entries that aren't published. */
  translateSeoWhenPublished: boolean;
  /** Off by default: MCP agents can't publish translations or translate SEO text. */
  agentsMayPublish: boolean;
  /** Off by default: MCP agents can't start batch jobs that retranslate (overwrite) existing translations. */
  agentsMayUpdateExisting: boolean;
  /** The administrator's default model for every language without its own; `null` uses `defaultModel`. */
  model: string | null;
  /** Thinking effort for `model`; `null` uses the model's default. */
  reasoning: string | null;
  /** The code fallback: `models.defaults`, else the first allowed model. */
  defaultModel: string;
  allowedModels: string[];
  locales: TranslationLocaleSettings[];
  instructions: {
    defaultText: string;
    mode: CustomizationMode;
    text: string;
  };
}

/** Token counts summed over one translation's model calls, retries included. */
export interface TranslationUsage extends TokenUsage {
  /** List-price estimate in USD, not an invoice; absent when the model's price is unknown or no call reported tokens. */
  estimatedCostUsd?: number | undefined;
}

/** `total` plus `usage`. The cost stays unknown once either side used tokens without a price. */
export function addTranslationUsage(
  total: TranslationUsage | undefined,
  usage: TranslationUsage | undefined,
): TranslationUsage | undefined {
  if (usage === undefined) return total;
  if (total === undefined) return usage;
  const unpriced = (value: TranslationUsage) => value.calls > value.unreportedCalls && value.estimatedCostUsd === undefined;
  const costs = [total.estimatedCostUsd, usage.estimatedCostUsd].filter((cost) => cost !== undefined);
  return {
    calls: total.calls + usage.calls,
    inputTokens: total.inputTokens + usage.inputTokens,
    cachedInputTokens: total.cachedInputTokens + usage.cachedInputTokens,
    outputTokens: total.outputTokens + usage.outputTokens,
    reasoningTokens: total.reasoningTokens + usage.reasoningTokens,
    unreportedCalls: total.unreportedCalls + usage.unreportedCalls,
    ...(unpriced(total) || unpriced(usage) || costs.length === 0 ? {} : { estimatedCostUsd: costs.reduce((sum, cost) => sum + cost, 0) }),
  };
}

export interface TranslationDebugAttempt {
  attempt: number;
  durationMs: number;
  systemPrompt: string;
  userPrompt: string;
  response: string | null;
  translations: Record<string, string> | null;
  error: string | null;
  /** What Workers AI reported about the reply. Absent when it reported nothing, or in traces saved before it existed. */
  providerResponse?:
    | {
        finishReason?: string | undefined;
        reasoningCharacters?: number | undefined;
        inputTokens?: number | undefined;
        cachedInputTokens?: number | undefined;
        outputTokens?: number | undefined;
        reasoningTokens?: number | undefined;
      }
    | undefined;
  /** List-price estimate in USD for this call; absent when its tokens or the model's price are unknown. */
  estimatedCostUsd?: number | undefined;
}

export interface TranslationDebugBatch {
  batch: number;
  segmentCount: number;
  segmentIds: string[];
  segmentLabels: string[];
  sourceCharacters: number;
  estimatedInputTokens: number;
  /** Glossary terms the prompt carried, out of the locale's whole glossary. Absent in traces saved before it existed. */
  glossaryTerms?: { sent: number; total: number } | undefined;
  /** Style rules the prompt carried, after their `when` conditions. Absent in traces saved before it existed. */
  glossaryRules?: { sent: number; total: number } | undefined;
  attempts: TranslationDebugAttempt[];
}

export interface TranslationDebugTrace {
  id: string;
  operation: "content" | "catalog" | "sandbox";
  provider: "workers-ai-binding" | "workers-ai-http";
  model: string;
  /** Extra Workers AI input sent with every request, such as thinking settings; the prompt and the output token limit aren't shown. */
  requestInput: Record<string, unknown> | null;
  maxOutputTokens: number;
  inputTokenBudget: number;
  maxSegmentsPerBatch: number | null;
  sourceLocale: string;
  targetLocale: string;
  batchCount: number;
  providerCallCount: number;
  durationMs: number;
  error: string | null;
  validationIssues: string[];
  batches: TranslationDebugBatch[];
}

/** What a translation would warn about, read from the source entry without calling the model. */
export interface TranslateContentCheckResponse {
  /** Custom block types that would be copied untranslated; empty when none. */
  unlistedBlockTypes: string[];
  /** Something else an editor should check by hand, such as same-page links; `null` when none. */
  notice: string | null;
  /** Each selected Portable Text or `blocks` field's top-level source blocks, which `translate-content`'s `blocks` can pick from. */
  blocks?: Record<string, ContentBlockSummary[]> | undefined;
  /** Why the selected text is too long for one translation; the other warnings are then empty. Picking fewer blocks can fit it. */
  tooLarge?: string | undefined;
  /** Fields whose blocks don't line up with the source's by `_key`, so `blocks` can't pick from them. */
  misalignedBlockFields?: string[] | undefined;
}

/** One top-level block of a Portable Text or `blocks` field. */
export interface ContentBlockSummary {
  key: string;
  type: string;
  /** A Portable Text block's style, such as `h2` or `normal`. */
  style?: string | undefined;
  /** The start of its translatable text; `""` when it has none. */
  preview: string;
  /** The target entry has no block with this key yet. Always false on a source entry. */
  isNew: boolean;
}

/**
 * `target` with the picked blocks of `translated` swapped in by `_key`. A picked block the target lacks goes
 * after the nearest block before it in `translated`. Every other target block stays, in its place.
 */
export function mergePickedBlocks(target: unknown, translated: readonly unknown[], picked: readonly string[]): unknown[] {
  const keyOf = (block: unknown): unknown => (typeof block === "object" && block !== null && "_key" in block ? block._key : undefined);
  const merged: unknown[] = Array.isArray(target) ? [...(target as readonly unknown[])] : [];
  let anchor = -1;
  for (const block of translated) {
    const key = keyOf(block);
    const at = key === undefined ? -1 : merged.findIndex((candidate) => keyOf(candidate) === key);
    if (typeof key === "string" && picked.includes(key)) {
      if (at === -1) {
        anchor += 1;
        merged.splice(anchor, 0, block);
      } else {
        merged[at] = block;
        anchor = at;
      }
    } else if (at !== -1) {
      anchor = at;
    }
  }
  return merged;
}

/** Most source entries one `batch/check` call reads. */
export const MAX_BATCH_CHECK_ENTRIES = 50;

/** What a batch job would warn about for one source entry. */
export interface BatchCheckEntry {
  entryId: string;
  /** Why the job would fail this entry, such as an unknown id; `null` when it can be translated. */
  problem: string | null;
  unlistedBlockTypes: string[];
  notice: string | null;
}

export interface BatchCheckResponse {
  entries: BatchCheckEntry[];
}

export type TranslateContentResponse =
  | {
      patch: Record<string, unknown>;
      batchCount: number;
      /** Something else an editor should check by hand, such as same-page links. */
      notice?: string | undefined;
      /** Custom block types copied untranslated because `blockFields` doesn't list them; never empty. */
      unlistedBlockTypes?: string[] | undefined;
      /** With `blocks`: each picked field's source blocks, the picked ones translated, before `patch` merged them into the saved entry. */
      translatedBlocks?: Record<string, unknown[]> | undefined;
      debug?: TranslationDebugTrace | undefined;
      /** This request's model calls only; a long entry's parts each report their own. */
      usage?: TranslationUsage | undefined;
    }
  | { patch: null; batchCount: number; error: string; debug: TranslationDebugTrace }
  | {
      patch: null;
      batchCount: number;
      next: TranslateContentNextPart;
      debug?: TranslationDebugTrace | undefined;
      usage?: TranslationUsage | undefined;
    };

/** A long entry is translated one part per request: send this back, with the same fields, to translate the next part. */
export interface TranslateContentNextPart {
  part: number;
  partCount: number;
  fingerprint: string;
  translations: Record<string, string>;
}

export interface CatalogLocaleSummary {
  locale: string;
  filePath: string;
  runtimeEnabled: boolean;
}

export interface CatalogEntryView {
  key: string;
  source: string | null;
  deployed: string | null;
  override: string | null;
  state: "active" | "synced" | "missing" | null;
}

export interface CatalogGroupView {
  key: string;
  title: string | null;
}

export interface CatalogViewResponse extends WithLocaleTags {
  defaultLocale: string;
  locale: string;
  locales: CatalogLocaleSummary[];
  groups: CatalogGroupView[];
  entries: CatalogEntryView[];
  /** How the catalog writes placeholders: `"polystella"` (`{{name}}`) or `"icu"` (`{name}`). */
  messageSyntax: "polystella" | "icu";
}

export type CatalogGenerationResponse =
  | {
      translations: Record<string, string>;
      tokenFailures: Array<{ key: string; missing: string[]; spurious: string[]; problems?: string[] | undefined }>;
      debug?: TranslationDebugTrace | undefined;
      usage?: TranslationUsage | undefined;
    }
  | { translations: null; tokenFailures: []; error: string; debug: TranslationDebugTrace };

export interface CatalogOverrideMutationResponse {
  key: string;
}

export interface CatalogClearSyncedResponse {
  locale: string;
  cleared: string[];
  /** Keys that changed between listing and deleting; they were left untouched. */
  skipped: string[];
}

export interface CatalogRuntimeMutationResponse {
  locale: string;
  enabled: boolean;
}

export interface CatalogExportResponse {
  filePath: string;
  filename: string;
  json: string;
}

export interface RuntimeOverridesResponse {
  enabled: boolean;
  overrides: Record<string, string>;
}

export type TranslationSandboxResponse =
  | { translation: string; debug?: TranslationDebugTrace | undefined; usage?: TranslationUsage | undefined }
  | { translation: null; error: string; debug: TranslationDebugTrace };

/** Most entry × locale translations one queued batch job may contain. */
export const MAX_BATCH_TRANSLATIONS = 5000;

export type BatchJobOutcome = "created" | "updated" | "skipped" | "failed";

export const MAX_JOB_INSTRUCTION_CHARACTERS = 2000;

/** Highest values for the settings that cost time and tokens; no Translation setting or job may go above them. */
export interface ModelSettingLimits {
  maxTokens: number;
  temperature: number;
  timeoutMs: number;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
}

/** One job's changes to Translation settings; `null` or `""` keeps the setting. */
export interface BatchJobSettings {
  /** Used for every locale of the job. */
  model: string | null;
  /** Thinking effort for `model`; `null` uses Translation settings' choice when it picks the same model, else the model's default. */
  reasoning: string | null;
  maxTokens: number | null;
  /** Sampling temperature; `null` or absent keeps Translation settings'. Not listed in job views. */
  temperature?: number | null | undefined;
  /** Milliseconds to wait for one model reply; `null` or absent keeps Translation settings'. Not listed in job views. */
  timeoutMs?: number | null | undefined;
  /** Milliseconds a streamed reply may send no first token; `null` or absent keeps Translation settings'. Not listed in job views. */
  firstTokenTimeoutMs?: number | null | undefined;
  /** Milliseconds a streamed reply may go quiet between tokens; `null` or absent keeps Translation settings'. Not listed in job views. */
  idleTimeoutMs?: number | null | undefined;
  /** Added after the configured translation instructions. */
  instructions: string;
}

export interface BatchJobView {
  id: string;
  collection: string;
  locales: string[];
  total: number;
  settings: BatchJobSettings | null;
  /** The job this one retried. */
  retryOf: string | null;
  /** `finished` once every queued translation has a result and listing is done. */
  status: "running" | "cancelled" | "finished";
  createdAt: string;
  publish: boolean;
  updateExisting: boolean;
  /** The queue is still listing the collection, so `total` can still grow. */
  listing: boolean;
  /** Listing stopped at `MAX_BATCH_TRANSLATIONS`; later entries were not queued. */
  truncated: boolean;
  /** Selected source entries, `"all"` for the whole collection, `null` for jobs started before PolyStella recorded this. */
  entryCount: number | "all" | null;
  counts: Record<BatchJobOutcome, number>;
  /** Summed over the job's rows; absent when no row recorded usage, such as rows saved before PolyStella tracked it. */
  usage?: TranslationUsage | undefined;
}

/** The translation a batch row created, updated, or found. `locale` is the content locale. */
export interface BatchTranslationLink {
  id: string;
  locale: string;
  slug: string | null;
  /** Whether a live version exists after the row ran. */
  published: boolean;
}

export interface BatchJobResultView {
  entryId: string;
  /** Source entry title, slug, or id, in that order. */
  title: string;
  /** The source entry's slug, not the translated entry's slug. */
  sourceSlug: string | null;
  locale: string;
  outcome: BatchJobOutcome;
  message: string | null;
  translation: BatchTranslationLink | null;
  usage?: TranslationUsage | undefined;
}

export interface BatchJobResultsResponse {
  results: BatchJobResultView[];
  nextCursor: string | null;
}

export interface BatchJobEntriesResponse {
  /** `locale` is the source entry's content locale, for its edit link. `deleted` entries can no longer be opened. */
  entries: Array<{ id: string; title: string; slug: string | null; locale: string | null; deleted: boolean }>;
  nextCursor: string | null;
}

export interface BatchJobsResponse extends WithLocaleTags {
  /** False when the deployment has no `batchQueueBinding`; the admin then translates in the browser only. */
  queueEnabled: boolean;
  jobs: BatchJobView[];
}

export const TRANSLATE_ENTRY_ACTIONS = ["check", "createDraft", "updateDraft"] as const;
export type TranslateEntryAction = (typeof TRANSLATE_ENTRY_ACTIONS)[number];

export interface TranslateEntryTarget {
  exists: boolean;
  id: string | null;
  /** Resolved EmDash content locale (may differ from the catalog code via `localeAliases`). */
  locale: string;
  status: string | null;
}

export interface TranslateEntryResponse {
  outcome: "checked" | "created" | "updated";
  target?: TranslateEntryTarget | undefined;
  fits?: boolean | undefined;
  partCount?: number | undefined;
  tooLarge?: string | undefined;
  blocks?: Record<string, ContentBlockSummary[]> | undefined;
  /** Picked block `_key`s absent from the existing target draft. */
  unmatchedBlockKeys?: Record<string, string[]> | undefined;
  /** Fields whose blocks don't line up with the source's by `_key`, so `blocks` can't pick from them. */
  misalignedBlockFields?: string[] | undefined;
  translation?: BatchTranslationLink | undefined;
  fieldsWritten?: string[] | undefined;
  unlistedBlockTypes?: string[] | undefined;
  notice?: string | null | undefined;
  warnings?: string[] | undefined;
  usage?: TranslationUsage | undefined;
}

export interface AgentTranslateEntryResponse extends Omit<TranslateEntryResponse, "outcome"> {
  outcome: "checked" | "confirmation_required" | "created" | "updated";
  summary?: string | undefined;
  confirm?: string | undefined;
}
