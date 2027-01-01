import {
  EMPTY_GLOSSARY,
  type Segment,
  type StyleRule,
  type TranslateBatchAttemptEvent,
  type TranslateSegmentsOptions,
  type TranslationOutcome,
  type Translator,
  estimateInputTokens,
  estimatePromptTokens,
  translateSegments,
} from "@cloudflare/polystella-core";
import {
  DEFAULT_UI_STRING_BATCH_SIZE,
  translateCatalogEntries,
  withTokenPreservationRule,
} from "@cloudflare/polystella-core/catalog/translate";
import type { Capacity } from "../capacity/capacity.js";
import { ALL_LOCALES, type Project, type ServiceAccount, accountCan, languageOf, sourceLocaleOf } from "../model.js";
import {
  type LayerModelSettings,
  type ModelCatalog,
  type ModelLimits,
  type ModelRequest,
  type ResolvedModelSettings,
  effectiveModelSettings,
  modelSettingsIndex,
  resolveModelSettings,
} from "../models.js";
import type { SnapshotStore } from "../server/ports.js";
import type { SqlDatabase } from "../server/sql.js";
import { type StoredReplay, loadModelSettings, loadProjects, loadRetiredSources } from "../server/store.js";
import { type ProviderCall, type TranslationUsage, callTokensOf, meteredTranslator, providerErrorsOf, usageOf } from "./calls.js";
import type { ReadContent, SourceText } from "./content.js";
import { createGate } from "./gate.js";
import { type PublishedGlossary, type PublishedRelease, loadPublishedRelease } from "./glossary.js";
import { type TranslationLimits, callTimes, checkLimit } from "./limits.js";
import { checkMarkup } from "./markup.js";
import {
  type CallHistory,
  type LocaleTranslation,
  type TranslationAnswer,
  type TranslationProblem,
  type TranslationResult,
  type TranslationStatus,
  afterAttempt,
  failure,
  localeResult,
  overallStatus,
  withoutGlossary,
} from "./outcomes.js";
import { type PlannedCalls, askForLimits, createPermits } from "./permits.js";
import { type TranslationPlan, allowedSource, planTranslation } from "./plan.js";
import { keptResult, openReplayKey, stillRunning } from "./replay.js";
import { TranslationRequestError, cut, idempotencyKey, listed, parseTranslationRequest } from "./request.js";
import { type Setup, setUp } from "./setup.js";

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
  requestLimits: TranslationLimits;
  /** Who may call the AI next, for the whole installation. Undefined: every call goes out without asking. */
  capacity?: Capacity | undefined;
  /** Lets work that never rejects go on after the answer, or once the caller has left. */
  keepRunning: (work: Promise<unknown>) => void;
}

/** One translation in the log. It holds no content, glossary text or provider message, only counts and fixed names. */
export type TranslationRecord =
  /** Refused before any call. */
  | { code: string; waitedMs?: number | undefined }
  /** Answered with the result of this earlier request, whose record has the cost. */
  | { replayOf: string }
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
      /** How long it waited for its first slot. Absent without `capacity`. */
      waitedMs?: number | undefined;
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
/** Estimated tokens of text in one call. Half of Core's default, so that slower models finish some calls before time runs out. */
const BATCH_INPUT_TOKENS = 2_000;
/** A translation can be longer than its source, so a batch fills at most half of what the model may write. */
const batchTokens = (maxTokens: number): number => Math.min(BATCH_INPUT_TOKENS, maxTokens / 2);

/** Core's instruction to keep placeholders, sent only with texts that have one. */
const PLACEHOLDER_RULES = withTokenPreservationRule(EMPTY_GLOSSARY).styleRules.map((rule) => ({
  ...rule,
  // Core's own {{ps_1}}, which stands for markup, has its own instruction.
  when: { pattern: "\\{\\{(?!ps_\\d+\\}\\})" },
}));

const LABEL_RULE = {
  category: "link labels",
  instruction: "In [words][label] and ![words][label], translate the words and keep the label exactly as written.",
  example: "[the guide][the guide] -> [le guide][the guide]",
  when: { pattern: "\\]\\[" },
} satisfies StyleRule;

/** The format's own instruction, followed by the `rules` that any of the texts needs. */
function withRules({ promptInstruction, texts }: ReadContent, rules: (StyleRule & { when: { pattern: string } })[]): string | undefined {
  const needed = rules.filter(({ when }) => {
    const pattern = new RegExp(when.pattern);
    return texts.some(({ text }) => pattern.test(text));
  });
  if (needed.length === 0) return promptInstruction;
  const lines = needed.map(({ category, instruction, example }) => `- [${category}] ${instruction}\n  Example: ${example}`);
  return [
    ...(promptInstruction === undefined ? [] : [promptInstruction]),
    ["PLACEHOLDER AND LINK RULES (always apply):", ...lines].join("\n"),
  ].join("\n\n");
}

interface ChainModel {
  id: string;
  translator: Translator;
}

/** The calls a text gets when its chain has more than two models. Each model takes at least one, so a sixth is never reached. */
const LONG_CHAIN_CALLS = 5;
/** The models of a chain that a call can go to. */
const modelIds = ({ first, fallbacks }: { first: ChainModel; fallbacks: ChainModel[] }): string[] =>
  [first, ...fallbacks].slice(0, LONG_CHAIN_CALLS).map(({ id }) => id);

/** What goes into every prompt for one locale beside the texts. */
type Guidance = PublishedGlossary & Pick<TranslateSegmentsOptions, "promptInstruction" | "documentContext" | "callerInstructions">;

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

/** Refuses a model that isn't allowed for every target. The same words whether or not the installation has it, so they don't tell. */
function refuseUnavailableModel(
  catalog: ModelCatalog,
  settings: LayerModelSettings[],
  { project, source, targetLocales, model: { model } }: TranslationPlan,
): void {
  if (model === undefined) return;
  const index = modelSettingsIndex(settings);
  const refused = targetLocales.filter(
    (locale) => !effectiveModelSettings(catalog, index, { project, source, locale }).allowed.includes(model),
  );
  if (refused.length > 0)
    throw new TranslationRequestError(
      "MODEL_NOT_AVAILABLE",
      `Model "${cut(model)}" can't be used to translate this content source into ${listed(refused)}`,
    );
}

/**
 * The locale's models, ready to call, or an error for the whole request. The caller can fix a temperature they sent, or a
 * saved one that only the model they named can't take. The rest of the stored settings are the operator's to fix.
 */
function localeModels(
  { catalog, limits, translator }: TranslationServices,
  settings: LayerModelSettings[],
  projects: Record<string, Project>,
  { project, source, model }: TranslationPlan,
  locale: string,
): { first: ChainModel; fallbacks: ChainModel[]; maxTokens: number } {
  const build = (request: ModelRequest) => {
    const { chain, ...own } = resolveModelSettings({ catalog, settings, workspace: { projects }, project, source, locale, request });
    const callLimits = translatorLimits({ catalog, limits }, own);
    const make = (id: string): ChainModel => ({ id, translator: makeTranslator(translator, id, callLimits) });
    const [first, ...fallbacks] = chain.map(make);
    if (!first) throw new Error("The model chain is empty");
    return { first, fallbacks, maxTokens: callLimits.maxTokens };
  };
  const works = (request: ModelRequest): boolean => succeeds(() => build(request));
  try {
    return build(model);
  } catch (error) {
    if (model.temperature !== null && works({ ...model, temperature: null })) {
      const refuse = (message: string): never => {
        throw new TranslationRequestError("OPTION_NOT_ALLOWED", message);
      };
      if (model.temperature !== undefined)
        refuse(
          `A model this request would use for ${locale} doesn't take model.temperature ${model.temperature}. Send another value, or null for none`,
        );
      const chainRefusesItsOwn = !works({}) && works({ temperature: null });
      if (model.model !== undefined && !chainRefusesItsOwn)
        refuse(`Model "${model.model}" doesn't take the temperature saved for ${locale}. Send model.temperature: null`);
    }
    throw new TranslationRequestError("MODEL_SETTINGS_INVALID", `The model settings for ${locale} don't work, so nothing was translated`, {
      cause: new Error(`No models for ${project}/${source} in ${locale}`, { cause: error }),
    });
  }
}

function succeeds(run: () => unknown): boolean {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

/** What the release says about translating into `locale`, with a warning when it says nothing. */
function guidance(
  { number, byLocale, contentLocale }: PublishedRelease,
  locale: string,
  { sourceLocale, content, documentContext, callerInstructions }: TranslationPlan,
): Guidance & { warnings: TranslationProblem[] } {
  const published = byLocale.get(locale);
  const { glossary, inflectionRules } = published ?? { glossary: EMPTY_GLOSSARY, inflectionRules: undefined };
  // Preferred translations are written for one language, so they don't fit a text in another.
  const fits = contentLocale === undefined || languageOf(contentLocale) === languageOf(sourceLocale);
  const preferredTranslations = fits ? glossary.preferredTranslations : {};
  const message =
    number === null
      ? "This content source has no release yet, so no glossary was used"
      : `Release ${number}, which this content source serves, has no glossary for ${locale}, so none was used. A newer release may have one`;
  // Core adds a catalog's own rules, which depend on its messages, and hides the labels of Markdown links from the model.
  const rules = content.format === "catalog" ? [] : content.format === "mdx" ? [...PLACEHOLDER_RULES, LABEL_RULE] : PLACEHOLDER_RULES;
  return {
    // Caller instructions win over style rules, so beside them these rules go where nothing does, as Core does for a catalog.
    glossary: {
      ...glossary,
      preferredTranslations,
      styleRules: callerInstructions === undefined ? [...glossary.styleRules, ...rules] : glossary.styleRules,
    },
    promptInstruction: callerInstructions === undefined ? content.promptInstruction : withRules(content, rules),
    documentContext,
    callerInstructions,
    inflectionRules,
    warnings: published ? [] : [{ code: "NO_GLOSSARY", message }],
  };
}

interface TranslationInput {
  account: ServiceAccount;
  body: unknown;
  /** As it was sent; null when it wasn't. */
  idempotencyKey: string | null;
  requestId: string;
  startedAt: number;
  signal: AbortSignal;
  log: (record: TranslationRecord) => void;
}

/**
 * All a request does before its first paid call: its checks, its glossary and models, and taking its `Idempotency-Key`. Only
 * the answer when an earlier request with that key has one.
 */
async function prepareTranslation(
  services: TranslationServices,
  { db, snapshots, wait }: Setup,
  { account, body, idempotencyKey: header, requestId, startedAt, log }: TranslationInput,
) {
  const { catalog, requestLimits, capacity } = services;
  const key = idempotencyKey(header);
  const request = parseTranslationRequest(body);
  const replayKey =
    key === undefined ? undefined : await openReplayKey(services, { key, account: account.id, request, requestId, startedAt, wait });
  const [projects, retired, settings, holder] = await Promise.all([
    loadProjects(db),
    loadRetiredSources(db),
    loadModelSettings(db),
    replayKey?.holder(),
  ]);
  const workspace = { projects };
  /** What the account may see of a result, by its rights now, whether the result is new or kept. */
  const shown = (result: TranslationResult, { project, source }: { project: string; source: string }): TranslationResult =>
    accountCan(account, "glossary:read", { project, source, locale: ALL_LOCALES }, retired) ? result : withoutGlossary(result);
  const replay = (first: StoredReplay): TranslationAnswer => {
    // Where the first request ran: one that names no project or source can mean another by now.
    allowedSource(account, { ...request, project: first.project, source: first.source }, workspace, retired);
    const result = keptResult(first);
    log({ replayOf: first.requestId });
    return { replayOf: first.requestId, ...shown(result, first) };
  };
  // Before the other checks: a setting that changed since then must not refuse a retry.
  if (holder) return { answer: replay(holder) };

  const plan = planTranslation(request, { account, workspace, retired, limits: catalog.limits, requestLimits });
  const { targetLocales } = plan;
  refuseUnavailableModel(catalog, settings, plan);
  const models = targetLocales.map((locale) => ({ locale, ...localeModels(services, settings, projects, plan, locale) }));
  const project = projects[plan.project];
  // Beside the reads that follow, so that it adds no wait.
  const capacityLimits = capacity && askForLimits(capacity);
  const release = await loadPublishedRelease({ db, snapshots }, plan, project && sourceLocaleOf(project, plan.source));
  const targets = models.map((target) => ({
    ...target,
    ...guidance(release, target.locale, plan),
    calls: [] as ProviderCall[],
    /** The size of the largest call Core wanted to make for each text, by its id. */
    callSizes: new Map<string, number>(),
    /** What became of the calls for each text, by its id. */
    histories: new Map<string, CallHistory>(),
  }));
  let inputTokens = 0;
  const plannedCalls: PlannedCalls[] = [];
  for (const target of targets) {
    const size = await sizeOf(release, target, plan);
    inputTokens += size.inputTokens;
    const chain = [target.first, ...target.fallbacks].map(({ id }) => id);
    plannedCalls.push({ locale: target.locale, chain, models: modelIds(target), callTokens: size.callTokens });
  }
  checkLimit(requestLimits, "inputTokens", inputTokens, "input tokens in its prompts for all target locales, by estimate");

  // After every check, so a refused request never takes the key.
  if (replayKey && !(await replayKey.claim(plan))) {
    const faster = await replayKey.holder();
    // Already gone again when that request failed at once.
    return { answer: faster ? replay(faster) : stillRunning(Date.now()) };
  }
  return { plan, release, targets, plannedCalls, capacityLimits, replayKey, shown };
}

/**
 * Checks and translates one request, with one published release for all its locales, or answers with what an earlier request
 * with its `Idempotency-Key` got. Throws a `TranslationRequestError` when the request is refused or cancelled, or when time runs
 * out or no slot is free before its first call; failed translations are in the result. `log` gets at most one record.
 */
export async function translateContent(services: TranslationServices, input: TranslationInput): Promise<TranslationAnswer> {
  const { catalog, requestLimits, capacity, keepRunning } = services;
  const { startedAt, signal, log } = input;
  const { lastCallAt, stopAt } = callTimes(startedAt, requestLimits);
  const prepared = await setUp(services, stopAt, signal, (setup) => prepareTranslation(services, setup, input));
  if ("answer" in prepared) return prepared.answer;
  const { plan, release, targets, plannedCalls, capacityLimits, replayKey, shown } = prepared;
  const { content, sourceLocale } = plan;

  // One gate per request, not one for the installation: on Workers a request whose caller left may never give its places back.
  const enter = createGate(MAX_CALLS_AT_ONCE, lastCallAt);
  const permits =
    capacity &&
    capacityLimits &&
    createPermits(
      { capacity, limits: capacityLimits, keepRunning },
      { project: plan.project, timeMs: requestLimits.timeMs, lastCallAt, stopAt },
    );
  let waitedMs: number | undefined;
  let refusal: TranslationRequestError | undefined;
  const validator = checkMarkup(content);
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
      segments: content.texts.length,
      characters: content.texts.reduce((total, { text }) => total + text.length, 0),
      status,
      locales,
      models: [...new Set(calls.map((call) => call.modelId))],
      usage: usageOf(calls, catalog),
      providerErrors: providerErrorsOf(calls),
      ...(waitedMs === undefined ? {} : { waitedMs }),
    };
  };

  // Ends every call of this request: when the caller leaves, or when one locale crashes. Not when time runs out, which
  // keeps what is finished: Core's `deadline` does that.
  const stop = new AbortController();
  const running = AbortSignal.any([signal, stop.signal]);
  let translated: (readonly [string, LocaleTranslation])[];
  try {
    if (permits) {
      const waitsSince = Date.now();
      try {
        refusal = await permits.waitForFirst(plannedCalls, enter, running);
      } finally {
        waitedMs = Date.now() - waitsSince;
      }
    }
    // The first paid call comes after this line.
    running.throwIfAborted();
    translated = await Promise.all(
      targets.map(async ({ locale, first, fallbacks, maxTokens, calls, callSizes, histories, warnings, ...guide }, rank) => {
        const models = modelIds({ first, fallbacks });
        // One locale after another, so that short time leaves whole locales. Places the first can't use go to the next. A
        // locale that has had timeouts and no reply yet goes last: its model may hang, and would use up everyone's time.
        const hangs = (): boolean => calls.some(({ error }) => error === "timeout") && !calls.some(({ answered }) => answered);
        const place = (waiting: AbortSignal | undefined) => enter(waiting, () => (hangs() ? targets.length : 0) + rank);
        const scope = { enter: place, lastCallAt, calls, refused: new Map<string, Error>() };
        const metered = ({ id, translator }: ChainModel, index: number): Translator =>
          meteredTranslator(translator, id, scope, permits?.forModel(locale, models, index));
        const outcomes = await translateTexts(content, {
          translator: metered(first, 0),
          fallbackTranslators: fallbacks.map((model, index) => metered(model, index + 1)),
          ...guide,
          sourceLocale,
          targetLocale: locale,
          // Core gives each model two calls before the next takes over. Any longer chain shares five, so a fourth model gets a
          // call only when an earlier one is unavailable.
          // After a refusal nothing is sent: Core only says why each text wasn't.
          maxRetries: refusal ? 0 : fallbacks.length > 1 ? LONG_CHAIN_CALLS - 1 : 2,
          retryMinTimeoutMs: RETRY_BACKOFF_MS,
          inputTokenBudget: batchTokens(maxTokens),
          validator,
          onAttempt: (attempt, together) => {
            const tokens = callTokensOf(attempt);
            for (const { id } of together) callSizes.set(id, Math.max(tokens, callSizes.get(id) ?? 0));
            for (const { id } of attempt.segments) histories.set(id, afterAttempt(histories.get(id), attempt));
          },
          signal: running,
          deadline: stopAt,
        });
        const misses = plan.cache === "bypass" ? 0 : content.texts.length;
        return [
          locale,
          {
            ...localeResult(content, outcomes, histories, warnings),
            usage: usageOf(calls, catalog),
            cache: { hits: 0, misses, bypassed: content.texts.length - misses },
          },
        ] as const;
      }),
    );
    // The results only say more when something else is wrong too.
    const refusedFor = refusal?.code === "REQUEST_TOO_LARGE" ? "SEGMENT_TOO_LARGE" : "CAPACITY_UNAVAILABLE";
    if (refusal && translated.every(([, { errors }]) => errors.every(({ code }) => code === refusedFor))) throw refusal;
  } catch (error) {
    const cancelled = signal.aborted;
    // Nobody will read what the other locales are still paying for. Logged without waiting for running calls, whose cost
    // stays unknown: a Worker whose caller left can be stopped at any moment, and the record with it.
    stop.abort();
    const isRefused = !cancelled && error instanceof TranslationRequestError;
    log(isRefused ? { code: error.code, waitedMs } : record(cancelled ? "cancelled" : "crashed"));
    const freed = replayKey?.free();
    if (cancelled) throw new TranslationRequestError("CANCELLED", "The caller cancelled the request");
    // Being turned away is on time even when the database isn't.
    if (!isRefused) await freed;
    throw error;
  } finally {
    permits?.end();
  }
  const locales = translated.map(([, result]) => result);
  const status = overallStatus(locales);
  const calls = targets.flatMap((target) => target.calls);
  log(
    record(
      status,
      Object.fromEntries(translated.map(([locale, r]) => [locale, [...new Set([...r.errors, ...r.warnings].map(({ code }) => code))]])),
    ),
  );
  const turnedAway = targets.flatMap((target, index) =>
    (locales[index]?.errors ?? []).flatMap(({ code, segment }) => {
      const id = content.texts.find(({ name }) => name === segment)?.id;
      return code === "CAPACITY_UNAVAILABLE" && id !== undefined
        ? [{ models: modelIds(target), tokens: target.callSizes.get(id) ?? 0 }]
        : [];
    }),
  );
  const result: TranslationResult = {
    ...(status === "failed" ? failure(locales, calls) : {}),
    status,
    results: Object.fromEntries(translated),
    usage: usageOf(calls, catalog),
    ...(permits && turnedAway.length > 0 ? { retryAfterSeconds: permits.retryAfterSeconds(turnedAway) } : {}),
  };
  // Kept with every glossary detail, since the rights of whoever asks again can differ.
  await (status === "failed" ? replayKey?.free() : replayKey?.save(result));
  return shown(result, plan);
}

type CoreOptions = Pick<
  TranslateSegmentsOptions,
  | "translator"
  | "fallbackTranslators"
  | "glossary"
  | "inflectionRules"
  | "promptInstruction"
  | "documentContext"
  | "callerInstructions"
  | "sourceLocale"
  | "targetLocale"
  | "maxRetries"
  | "retryMinTimeoutMs"
  | "validator"
  | "signal"
  | "deadline"
> & {
  inputTokenBudget: number;
  /** After each attempt at a call, sent or not. `together` are the texts that a repeat of the request sends in one call with them. */
  onAttempt?: ((attempt: TranslateBatchAttemptEvent, together: Segment[]) => void) | undefined;
};

/** Translates every text into one locale with Core, which has one way for catalogs and one for everything else. */
async function translateTexts(
  content: ReadContent,
  { onAttempt, ...options }: CoreOptions,
): Promise<ReadonlyMap<string, TranslationOutcome>> {
  if (content.format !== "catalog") {
    const { outcomes } = await translateSegments({
      ...options,
      segments: content.texts,
      ...(content.groups === undefined ? {} : { groups: content.groups }),
      partialResults: true,
      onBatchAttempt: (attempt) => onAttempt?.(attempt, attempt.segments),
      // Every batch waits at the gate from the start, or places would go to other locales between two of them.
      concurrency: content.texts.length,
    });
    return outcomes ?? new Map();
  }
  // Core sends the batches of one catalog one after another, so each batch is its own catalog here.
  const translated = await Promise.all(
    catalogBatches(content.texts, options.inputTokenBudget).map(async (batch) => {
      const attempts: TranslateBatchAttemptEvent[] = [];
      const { outcomes = new Map<string, TranslationOutcome>() } = await translateCatalogEntries({
        ...options,
        entries: batch.map(({ name, text }) => ({ key: name, source: text })),
        messageContext: Object.fromEntries(batch.flatMap(({ name, context }) => (context === undefined ? [] : [[name, context]]))),
        messageSyntax: content.messageSyntax,
        partialResults: true,
        onBatchAttempt: (attempt) => {
          attempts.push(attempt);
        },
      });
      // Core numbers the messages of each catalog by itself, without those it can't read. Only their outcomes tell which those are.
      const numbered = batch.filter(({ name }) => {
        const outcome = outcomes.get(name);
        return outcome?.status !== "failed" || !outcome.codes.includes("INVALID_SOURCE_MESSAGE");
      });
      for (const attempt of attempts) {
        const segments = attempt.segments.flatMap(({ id }) => numbered[Number(id.slice(CATALOG_ID.length))] ?? []);
        onAttempt?.({ ...attempt, segments }, batch);
      }
      return [...outcomes];
    }),
  );
  return new Map(translated.flat());
}

/** What Core puts before a message's number in its catalog. */
const CATALOG_ID = "catalog:";

/** Core's two limits for one call, on tokens and on messages, applied together: never more calls than Core would send. */
function catalogBatches(texts: SourceText[], inputTokenBudget: number): SourceText[][] {
  const batches: SourceText[][] = [];
  let batch: SourceText[] = [];
  let tokens = 0;
  for (const text of texts) {
    const sizeAs = (index: number): number => estimateInputTokens([{ ...text, id: `${CATALOG_ID}${index}` }]);
    if (batches.length === 0 || batch.length === DEFAULT_UI_STRING_BATCH_SIZE || tokens + sizeAs(batch.length) > inputTokenBudget) {
      batch = [];
      batches.push(batch);
      tokens = 0;
    }
    tokens += sizeAs(batch.length);
    batch.push(text);
  }
  return batches;
}

/**
 * The estimated size of all prompts for one locale, and of each call with its reply, from Core building them with a translator that
 * sends nothing. Refuses a text whose prompt Core wouldn't send, before anything is paid for the others.
 */
async function sizeOf(
  release: PublishedRelease,
  { locale, maxTokens }: { locale: string; maxTokens: number },
  plan: TranslationPlan,
): Promise<{ inputTokens: number; callTokens: number[] }> {
  const { content, sourceLocale, documentContext, callerInstructions } = plan;
  const measure = async (sent: TranslationPlan): Promise<{ inputTokens: number; callTokens: number[]; tooLong: SourceText[] }> => {
    let inputTokens = 0;
    const callTokens: number[] = [];
    const sendsNothing: Translator = {
      modelId: "none",
      translate: (systemPrompt, userPrompt) => {
        inputTokens += estimatePromptTokens({ systemPrompt, userPrompt });
        callTokens.push(callTokensOf({ systemPrompt, userPrompt }));
        return Promise.reject(new Error("Nothing is sent while the sizes are checked"));
      },
    };
    const { warnings: _unused, ...guide } = guidance(release, locale, sent);
    const outcomes = await translateTexts(content, {
      ...guide,
      translator: sendsNothing,
      sourceLocale,
      targetLocale: locale,
      maxRetries: 0,
      inputTokenBudget: batchTokens(maxTokens),
    });
    const tooLong = content.texts.filter(({ id }) => {
      const outcome = outcomes.get(id);
      return outcome?.status === "failed" && outcome.codes.includes("SEGMENT_TOO_LARGE");
    });
    return { inputTokens, callTokens, tooLong };
  };
  const { tooLong: oversized, ...size } = await measure(plan);
  if (oversized.length === 0) return size;
  const notes = [
    ...(callerInstructions === undefined ? [] : ["instructions"]),
    ...(documentContext === undefined ? [] : ["context.document"]),
  ];
  // A text that is too long without the notes comes first: shortening them wouldn't help it.
  const alone =
    notes.length === 0 ? oversized : (await measure({ ...plan, documentContext: undefined, callerInstructions: undefined })).tooLong;
  const [named] = alone.length > 0 ? alone : oversized;
  const name = content.format === "text" ? `Paragraph ${named?.name}` : `The text "${cut(named?.name ?? "")}"`;
  const split = content.format === "text" ? "Split it with a blank line" : "Split it, or shorten its hint";
  throw new TranslationRequestError(
    "SEGMENT_TOO_LARGE",
    alone.length > 0
      ? `${name}, with the glossary and rules sent beside it, is too long for one model call. ${split}`
      : `${name} fits one model call, but not with ${notes.join(" and ")} beside it. Shorten ${notes.join(" or ")}, or split the text`,
  );
}
