import {
  type ApplicableGlossary,
  DEFAULT_INPUT_TOKEN_BUDGET,
  DEFAULT_MAX_PROMPT_TOKENS,
  EMPTY_GLOSSARY,
  type Segment,
  type TranslationFailureCode,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
  buildPrompt,
  estimatePromptTokens,
  selectApplicableGlossary,
  translateSegments,
} from "@cloudflare/polystella-core";
import {
  describeTokenValidationIssue,
  validateTokenPreservation,
  withTokenPreservationRule,
} from "@cloudflare/polystella-core/catalog/translate";
import { ALL_LOCALES, type Project, type ServiceAccount, accountCan, languageOf, sourceLocaleOf } from "../model.js";
import {
  type LayerModelSettings,
  type ModelCatalog,
  type ModelLimits,
  type ResolvedModelSettings,
  resolveModelSettings,
} from "../models.js";
import type { SnapshotStore } from "../server/ports.js";
import type { SqlDatabase } from "../server/sql.js";
import { loadModelSettings, loadProjects, loadRetiredSources } from "../server/store.js";
import { type ProviderCall, type TranslationUsage, meteredTranslator, providerErrorsOf, usageOf } from "./calls.js";
import { createGate } from "./gate.js";
import { type PublishedGlossary, type PublishedRelease, loadPublishedRelease } from "./glossary.js";
import { type TranslationPlan, planTranslation } from "./plan.js";
import { TranslationRequestError } from "./request.js";
import { type Paragraphs, joinParagraphs, splitParagraphs } from "./text.js";

/** The settings for each call to one model. A limit left out isn't set anywhere, so the model's own default applies. */
export type TranslatorLimits = Omit<ResolvedModelSettings, "chain" | "maxTokens"> & { maxTokens: number };

/**
 * Makes the translator for one of the deployment's models. Called for every model a request may use, before its first call,
 * and by `/ready`, which anyone may ask: keep it cheap and make no call.
 */
export type TranslatorFactory = (modelId: string, limits: TranslatorLimits) => Translator;

export interface TranslationServices {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  catalog: ModelCatalog;
  /** Only the limits the deployment set itself; `catalog` fills the others with PolyStella's ceilings. */
  limits: Partial<ModelLimits>;
  translator: TranslatorFactory;
}

/** A problem with one locale's translation. */
export interface TranslationProblem {
  code: string;
  message: string;
  /** The paragraph it is about, counted from 1; absent when it is about the whole locale. */
  segment?: string | undefined;
  /** The glossary entries that were missed, only for callers that may read the glossary. */
  details?: string[] | undefined;
}

/** `partial`: some paragraphs couldn't be translated and keep their original text. `failed`: none could. */
export type TranslationStatus = "success" | "partial" | "failed";

export interface LocaleTranslation {
  status: TranslationStatus;
  /** Absent when the locale failed. */
  content?: string | undefined;
  /** The models whose text is in `content`. */
  modelsUsed: string[];
  warnings: TranslationProblem[];
  errors: TranslationProblem[];
  usage: TranslationUsage;
  /** Paragraphs by where they came from. Nothing is cached yet, so `hits` is always 0. */
  cache: { hits: number; misses: number; bypassed: number };
}

export interface TranslationResult {
  /** Why the request failed, set only when no locale has a usable translation. */
  error?: string | undefined;
  code?: "TRANSLATION_FAILED" | "OUTPUT_TOO_LONG" | undefined;
  status: TranslationStatus;
  results: Record<string, LocaleTranslation>;
  usage: TranslationUsage;
}

/** One translation in the log. It holds no content, glossary text or provider message, only counts and fixed names. */
export type TranslationRecord =
  /** Refused before any call. */
  | { code: string }
  | {
      project: string;
      source: string;
      release: number | null;
      format: string;
      /** Only the language: the rest of a locale tag can carry any text a caller likes. */
      sourceLanguage: string;
      segments: number;
      characters: number;
      status: TranslationStatus | "cancelled" | "crashed";
      /** The codes of each target locale's errors and warnings; empty when the request ended early. */
      locales: Record<string, string[]>;
      /** Every model that was called. */
      models: string[];
      usage: TranslationUsage;
      providerErrors: Record<string, number>;
    };

/** A factory's error message may hold the provider's words or a key, so a log gets only its class and the model. */
export function makeTranslator(factory: TranslatorFactory, modelId: string, limits: TranslatorLimits): Translator {
  try {
    return factory(modelId, limits);
  } catch (error) {
    const thrown = error instanceof Error ? error.constructor.name : "a value that isn't an Error";
    throw new Error(`translator threw ${thrown} for model "${modelId}"`);
  }
}

const MAX_CALLS_AT_ONCE = 4;
const DEFAULT_MAX_TOKENS = 8192;
const RETRY_BACKOFF_MS = 250;

const PROBLEMS: Partial<Record<TranslationFailureCode, string>> = {
  PLACEHOLDER_MISMATCH: "The translation lost or added a {{placeholder}}",
  GLOSSARY_MISMATCH: "The translation doesn't follow the glossary",
  INCOMPLETE_REPLY: "The model's reply was incomplete or malformed",
  OUTPUT_TOO_LONG: "The translation is longer than the model may write in one reply",
  SEGMENT_TOO_LARGE: "The text and its instructions are too long for one model call",
};

const problem = (code: TranslationFailureCode, segment: string, details: string[] | undefined): TranslationProblem => ({
  code,
  message: PROBLEMS[code] ?? "The model provider couldn't answer",
  segment,
  ...(details === undefined ? {} : { details }),
});

/** Only `{{name}}` placeholders; the finding goes to the model, so it names what is missing or extra. */
const keepPlaceholders: TranslationValidator = ({ translations }) =>
  translations.flatMap(({ segment, translation }) => {
    const issue = validateTokenPreservation(segment.id, segment.text, translation);
    return issue ? [{ id: segment.id, severity: "blocking" as const, message: describeTokenValidationIssue(issue).join("; ") }] : [];
  });

/** Core's instruction to keep placeholders, sent only with paragraphs that have one. */
const PLACEHOLDER_RULES = withTokenPreservationRule(EMPTY_GLOSSARY).styleRules.map((rule) => ({ ...rule, when: { pattern: "\\{\\{" } }));

interface ChainModel {
  id: string;
  translator: Translator;
}

/** What a translator is built with. `own` is what model settings set for the locale; `/ready` asks with none. */
export function translatorLimits(
  { catalog, limits }: Pick<TranslationServices, "catalog" | "limits">,
  own: Omit<ResolvedModelSettings, "chain"> = {},
): TranslatorLimits {
  const { firstTokenTimeoutMs = limits.firstTokenTimeoutMs, idleTimeoutMs = limits.idleTimeoutMs } = own;
  return {
    ...own,
    maxTokens: own.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, catalog.limits.maxTokens),
    timeoutMs: own.timeoutMs ?? catalog.limits.timeoutMs,
    ...(firstTokenTimeoutMs === undefined ? {} : { firstTokenTimeoutMs }),
    ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
  };
}

/** The locale's model chain, ready to call, or an error for the whole request: a caller can't fix a stored setting. */
function localeModels(
  { catalog, limits, translator }: TranslationServices,
  settings: LayerModelSettings[],
  projects: Record<string, Project>,
  { project, source }: TranslationPlan,
  locale: string,
): { first: ChainModel; fallbacks: ChainModel[]; maxTokens: number } {
  try {
    const { chain, ...own } = resolveModelSettings({ catalog, settings, workspace: { projects }, project, source, locale });
    const callLimits = translatorLimits({ catalog, limits }, own);
    const make = (id: string): ChainModel => ({ id, translator: makeTranslator(translator, id, callLimits) });
    const [first, ...fallbacks] = chain.map(make);
    if (!first) throw new Error("The model chain is empty");
    return { first, fallbacks, maxTokens: callLimits.maxTokens };
  } catch (error) {
    throw new TranslationRequestError("MODEL_SETTINGS_INVALID", `The model settings for ${locale} don't work, so nothing was translated`, {
      cause: new Error(`No models for ${project}/${source} in ${locale}`, { cause: error }),
    });
  }
}

/** What the release says about translating into `locale`, with a warning when it says nothing. */
function guidance(
  { number, byLocale, contentLocale }: PublishedRelease,
  locale: string,
  sourceLocale: string,
): PublishedGlossary & { warnings: TranslationProblem[] } {
  const published = byLocale.get(locale);
  const { glossary, inflectionRules } = published ?? { glossary: EMPTY_GLOSSARY, inflectionRules: undefined };
  // Preferred translations are written for one language, so they don't fit a text in another.
  const fits = contentLocale === undefined || languageOf(contentLocale) === languageOf(sourceLocale);
  const preferredTranslations = fits ? glossary.preferredTranslations : {};
  const message =
    number === null
      ? "This content source has no release yet, so no glossary was used"
      : `Release ${number}, which this content source serves, has no glossary for ${locale}, so none was used. A newer release may have one`;
  return {
    glossary: { ...glossary, preferredTranslations, styleRules: [...glossary.styleRules, ...PLACEHOLDER_RULES] },
    inflectionRules,
    warnings: published ? [] : [{ code: "NO_GLOSSARY", message }],
  };
}

/**
 * Checks and translates one request, with one published release for all its locales. Throws a `TranslationRequestError`
 * when the request is refused or cancelled; failed translations are in the result. `log` gets at most one record.
 */
export async function translateContent(
  services: TranslationServices,
  { account, body, signal, log }: { account: ServiceAccount; body: unknown; signal: AbortSignal; log: (record: TranslationRecord) => void },
): Promise<TranslationResult> {
  const { db, catalog } = services;
  const [projects, retired, settings] = await Promise.all([loadProjects(db), loadRetiredSources(db), loadModelSettings(db)]);
  const plan = planTranslation(body, { account, workspace: { projects }, retired, formats: ["text"] });
  const { content, sourceLocale, targetLocales } = plan;
  if (content.format !== "text") throw new Error(`The plan let ${content.format} through`);
  const text = splitParagraphs(content.text);
  const segments = text.paragraphs.map((paragraph, i): Segment => ({ id: String(i + 1), text: paragraph }));
  const models = targetLocales.map((locale) => ({ locale, ...localeModels(services, settings, projects, plan, locale) }));
  const project = projects[plan.project];
  const release = await loadPublishedRelease(services, plan, project && sourceLocaleOf(project, plan.source));
  const targets = models.map((target) => ({
    ...target,
    ...guidance(release, target.locale, sourceLocale),
    calls: [] as ProviderCall[],
  }));
  for (const target of targets) refuseOversized(segments, content.text, target, { sourceLocale, targetLocale: target.locale });

  const mayReadGlossary = accountCan(
    account,
    "glossary:read",
    { project: plan.project, source: plan.source, locale: ALL_LOCALES },
    retired,
  );
  // One gate per request, not one for the installation: on Workers a request whose caller left may never give its places back.
  const enter = createGate(MAX_CALLS_AT_ONCE);
  const record = (
    status: Extract<TranslationRecord, { status: string }>["status"],
    locales: Record<string, string[]> = {},
  ): TranslationRecord => {
    const calls = targets.flatMap((target) => target.calls);
    return {
      project: plan.project,
      source: plan.source,
      release: release.number,
      format: content.format,
      sourceLanguage: languageOf(sourceLocale),
      segments: segments.length,
      characters: content.text.length,
      status,
      locales,
      models: [...new Set(calls.map((call) => call.modelId))],
      usage: usageOf(calls, catalog),
      providerErrors: providerErrorsOf(calls),
    };
  };

  // Ends every call of this request: when the caller leaves, or when one locale crashes. A time limit for the whole
  // request belongs here too.
  const stop = new AbortController();
  const running = AbortSignal.any([signal, stop.signal]);
  let translated: (readonly [string, LocaleTranslation])[];
  try {
    // The first paid call comes after this line.
    running.throwIfAborted();
    translated = await Promise.all(
      targets.map(async ({ locale, first, fallbacks, maxTokens, calls, glossary, inflectionRules, warnings }) => {
        const scope = { enter, calls, refused: new Map<string, Error>() };
        const { outcomes } = await translateSegments({
          translator: meteredTranslator(first.translator, first.id, scope),
          fallbackTranslators: fallbacks.map(({ id, translator }) => meteredTranslator(translator, id, scope)),
          segments,
          glossary,
          inflectionRules,
          sourceLocale,
          targetLocale: locale,
          // Core gives each model two calls before the next takes over. Any longer chain shares five, so a fourth model gets a
          // call only when an earlier one is unavailable.
          maxRetries: fallbacks.length > 1 ? 4 : 2,
          retryMinTimeoutMs: RETRY_BACKOFF_MS,
          concurrency: MAX_CALLS_AT_ONCE,
          // A translation can be longer than its source, so a batch fills at most half of what the model may write.
          inputTokenBudget: Math.min(DEFAULT_INPUT_TOKEN_BUDGET, maxTokens / 2),
          partialResults: true,
          validator: keepPlaceholders,
          signal: running,
        });
        const misses = plan.cache === "bypass" ? 0 : segments.length;
        return [
          locale,
          {
            ...localeResult(text, segments, outcomes ?? new Map(), warnings, mayReadGlossary),
            usage: usageOf(calls, catalog),
            cache: { hits: 0, misses, bypassed: segments.length - misses },
          },
        ] as const;
      }),
    );
  } catch (error) {
    const cancelled = signal.aborted;
    // Nobody will read what the other locales are still paying for. Logged without waiting for running calls, whose cost
    // stays unknown: a Worker whose caller left can be stopped at any moment, and the record with it.
    stop.abort();
    log(record(cancelled ? "cancelled" : "crashed"));
    if (cancelled) throw new TranslationRequestError("CANCELLED", "The caller cancelled the request");
    throw error;
  }
  const locales = translated.map(([, result]) => result);
  const status = overallStatus(locales);
  log(
    record(
      status,
      Object.fromEntries(translated.map(([locale, r]) => [locale, [...new Set([...r.errors, ...r.warnings].map(({ code }) => code))]])),
    ),
  );
  return {
    ...(status === "failed" ? failure(locales) : {}),
    status,
    results: Object.fromEntries(translated),
    usage: usageOf(
      targets.flatMap((target) => target.calls),
      catalog,
    ),
  };
}

/** Refuses a paragraph whose prompt Core wouldn't send, before anything is paid for the others. */
function refuseOversized(
  segments: Segment[],
  text: string,
  { glossary, inflectionRules }: PublishedGlossary,
  locales: { sourceLocale: string; targetLocale: string },
): void {
  const match = { sourceLocale: locales.sourceLocale, inflectionRules };
  const used = selectApplicableGlossary(glossary, [{ text }], match);
  // A pattern can match only where a paragraph starts or ends, which the whole text doesn't show, so all of them count here.
  const styleRules = glossary.styleRules.filter((rule) => used.styleRules.includes(rule) || (rule.when && "pattern" in rule.when));
  const all = { ...used, styleRules, version: "" };
  const fits = (segment: Segment, applicable: ApplicableGlossary): boolean =>
    estimatePromptTokens(buildPrompt({ ...locales, segments: [segment], glossary: { ...applicable, version: "" } })) <=
    DEFAULT_MAX_PROMPT_TOKENS;
  // When the longest paragraph fits with everything the text uses, each fits with its own share of it.
  const longest = segments.reduce((a, b) => (b.id.length + b.text.length > a.id.length + a.text.length ? b : a));
  if (fits(longest, all)) return;
  const oversized = segments.find((segment) => !fits(segment, selectApplicableGlossary(all, [segment], match)));
  if (oversized)
    throw new TranslationRequestError(
      "SEGMENT_TOO_LARGE",
      `Paragraph ${oversized.id}, with the instructions sent beside it, is too long for one model call. Split it with a blank line`,
    );
}

function localeResult(
  { paragraphs, gaps }: Paragraphs,
  segments: Segment[],
  outcomes: ReadonlyMap<string, TranslationOutcome>,
  localeWarnings: TranslationProblem[],
  mayReadGlossary: boolean,
): Omit<LocaleTranslation, "usage" | "cache"> {
  const errors: TranslationProblem[] = [];
  const warnings = [...localeWarnings];
  const modelsUsed = new Set<string>();
  let failed = 0;
  const translated = segments.map(({ id }, i) => {
    const outcome = outcomes.get(id);
    if (outcome?.status === "translated") {
      modelsUsed.add(outcome.modelId);
      if (outcome.warnings) warnings.push(problem("GLOSSARY_MISMATCH", id, mayReadGlossary ? outcome.warnings : undefined));
      return outcome.translation;
    }
    failed += 1;
    // The only check of ours that Core runs is the one for placeholders.
    const codes = (outcome?.codes ?? ["PROVIDER_ERROR"]).map((code) => (code === "BLOCKED_BY_VALIDATOR" ? "PLACEHOLDER_MISMATCH" : code));
    // Core's reasons for several codes come in one list, where a provider's words can stand beside the glossary's.
    const details = mayReadGlossary && codes.length === 1 && codes[0] === "GLOSSARY_MISMATCH" ? outcome?.reasons : undefined;
    errors.push(...codes.map((code) => problem(code, id, details)));
    return paragraphs[i] ?? "";
  });
  const status = failed === 0 ? "success" : failed === segments.length ? "failed" : "partial";
  return {
    status,
    ...(status === "failed" ? {} : { content: joinParagraphs({ paragraphs: translated, gaps }) }),
    modelsUsed: [...modelsUsed],
    warnings,
    errors,
  };
}

function overallStatus(locales: LocaleTranslation[]): TranslationStatus {
  const [first] = locales;
  return first && locales.every(({ status }) => status === first.status) ? first.status : "partial";
}

/** Only when length is all that went wrong can the caller fix it, by sending less. */
const failure = (locales: LocaleTranslation[]): Pick<TranslationResult, "error" | "code"> =>
  locales.every(({ errors }) => errors.every(({ code }) => code === "OUTPUT_TOO_LONG"))
    ? { error: "Every translation is longer than the model may write in one reply. Send shorter paragraphs", code: "OUTPUT_TOO_LONG" }
    : { error: "Nothing could be translated. Each locale's errors say why", code: "TRANSLATION_FAILED" };
