import pRetry, { AbortError as StopRetrying } from "p-retry";

import { applicableBySegment, type ApplicableGlossary } from "./applicable-glossary.js";
import { estimateInputTokens } from "./batch.js";
import type { Checkpoints } from "./checkpoint.js";
import { isDeadlineExceededError } from "./deadline.js";
import {
  doNotTranslateTerm,
  preferredTranslationTexts,
  type Glossary,
  type GlossaryInflectionRules,
  type GlossaryStats,
} from "./glossary.js";
import { createAttemptBudget, splitOnOutputExhaustion, switchModelAfter, takeCall, type AttemptBudget } from "./output-exhaustion.js";
import { buildScopedPrompt, parseReply, type BuiltPrompt } from "./prompt.js";
import type { Segment } from "./segment.js";
import { isOutputExhaustedError, isPermanentProviderError, type ProviderResponseInfo, type Translator } from "./translator.js";

/** Options for translating and validating one provider request. */
export interface TranslateBatchOptions {
  translator: Translator;
  /**
   * The models tried after `translator`, in order; with it, they form the fallback chain. Each model with another after
   * it gets two of the batch's calls, its first and one retry, before what is still unresolved moves to the next; the
   * last gets the calls left. A model whose provider confirms it is unavailable (`ModelUnavailableError`), or that runs
   * out of output tokens on one segment alone, hands over at once. Default: none, so `translator` gets every call.
   */
  fallbackTranslators?: readonly Translator[] | undefined;
  segments: Segment[];
  glossary: Glossary;
  sourceLocale: string;
  targetLocale: string;
  /** The project context: what the project is and how it is translated in general. */
  context?: string | undefined;
  /** What the whole input is about. Glossary entries and style rules that match it apply too. Blank is the same as not set. */
  documentContext?: string | undefined;
  /** The file format's or host's own instruction, such as which markers to keep. Core adds its markup rule and corrections. */
  promptInstruction?: string | undefined;
  /**
   * How the caller wants this one call translated, such as "address the reader informally". They win over `context`, style
   * rules and notes, and over nothing else; Core's checks ignore them. Named for who writes them, unlike
   * `promptInstruction` (the file format or host) and `context` (the project). Blank is the same as not set.
   */
  callerInstructions?: string | undefined;
  /** See `GlossaryMatchOptions`. Not part of the glossary, so it doesn't change glossary hashes. */
  matchInflections?: boolean | undefined;
  /** See `GlossaryMatchOptions`. Not part of the glossary, so it doesn't change glossary hashes. */
  inflectionRules?: GlossaryInflectionRules | undefined;
  /**
   * Default 0. The batch may make `maxRetries + 1` provider calls, smaller requests after output exhaustion and calls to
   * fallback models included.
   */
  maxRetries?: number;
  onRetry?: ((event: TranslateBatchRetryEvent) => void) | undefined;
  onBatchAttempt?: ((event: TranslateBatchAttemptEvent) => void) | undefined;
  retryMinTimeoutMs?: number;
  retryFactor?: number;
  retryRandomize?: boolean;
  signal?: AbortSignal | undefined;
}

/** A failed provider attempt that another follows: a retry, or smaller requests after the model ran out of output tokens. */
export interface TranslateBatchRetryEvent {
  attempt: number;
  totalAttempts: number;
  error: Error;
}

/** Prompts, normalized response, and parsing outcome for one provider attempt. */
export interface TranslateBatchAttemptEvent {
  attempt: number;
  totalAttempts: number;
  modelId: string;
  segments: Segment[];
  estimatedInputTokens: number;
  sourceCharacters: number;
  systemPrompt: string;
  userPrompt: string;
  /** The glossary terms and rules this prompt carried, out of all; a catalog's message rules count only without `callerInstructions`. */
  glossary: GlossaryStats;
  /** What the provider reported about the reply, when it reports anything. */
  providerResponse?: ProviderResponseInfo | undefined;
  response?: string | undefined;
  translations?: Map<string, string> | undefined;
  durationMs: number;
  error?: unknown;
}

/**
 * Halves `batch` until each part's prompt, sized by `measure`, is within `maxPromptTokens`. A segment over it on its own
 * goes to `onTooLarge` and is left out. Not part of the public API.
 */
export function splitToPromptCeiling(
  batch: Segment[],
  maxPromptTokens: number,
  measure: (segments: Segment[]) => number,
  onTooLarge: (segment: Segment, tokens: number) => void,
): Segment[][] {
  const tokens = measure(batch);
  if (tokens <= maxPromptTokens) return [batch];
  const [only] = batch;
  if (batch.length === 1 && only !== undefined) {
    onTooLarge(only, tokens);
    return [];
  }
  const middle = Math.ceil(batch.length / 2);
  return [batch.slice(0, middle), batch.slice(middle)].flatMap((half) => splitToPromptCeiling(half, maxPromptTokens, measure, onTooLarge));
}

type BatchPromptOptions = Pick<
  TranslateBatchOptions,
  | "segments"
  | "glossary"
  | "sourceLocale"
  | "targetLocale"
  | "context"
  | "documentContext"
  | "promptInstruction"
  | "callerInstructions"
  | "matchInflections"
  | "inflectionRules"
>;

/**
 * The prompt one batch sends. Each segment is its own message: it gets the glossary entries its text or the document
 * context uses, and an entry only some segments use names them.
 */
export function buildBatchPrompt(options: BatchPromptOptions): BuiltPrompt & { glossaryStats: GlossaryStats } {
  return buildBatchPromptFor(options, applicablePerSegment(options));
}

/** `buildBatchPrompt` with each segment's applicable glossary already chosen, as for a group. Not exported from the package. */
export function buildBatchPromptFor(
  options: BatchPromptOptions,
  applicable: ReadonlyMap<string, ApplicableGlossary>,
): BuiltPrompt & { glossaryStats: GlossaryStats } {
  return { ...buildScopedPrompt(options, applicable), glossaryStats: sentGlossaryStats(options.glossary, options.segments, applicable) };
}

function applicablePerSegment(options: BatchPromptOptions): Map<string, ApplicableGlossary> {
  return applicableBySegment(
    options.glossary,
    options.segments.map((segment) => [segment]),
    {
      matchInflections: options.matchInflections,
      sourceLocale: options.sourceLocale,
      inflectionRules: options.inflectionRules,
      documentContext: options.documentContext,
    },
  );
}

function sentGlossaryStats(
  glossary: Glossary,
  segments: readonly Segment[],
  applicable: ReadonlyMap<string, ApplicableGlossary>,
): GlossaryStats {
  const units = new Set(segments.flatMap(({ id }) => applicable.get(id) ?? []));
  const terms = new Set([...units].flatMap((unit) => unit.doNotTranslate.map(doNotTranslateTerm)));
  const preferred = new Map([...units].flatMap((unit) => Object.entries(unit.preferredTranslations)));
  const rules = new Set([...units].flatMap((unit) => unit.styleRules));
  return {
    totalTerms: glossary.doNotTranslate.length + Object.keys(glossary.preferredTranslations).length,
    sentTerms: terms.size + preferred.size,
    sentCharacters:
      [...terms].reduce((total, term) => total + term.length, 0) +
      [...preferred].reduce(
        (total, [source, target]) =>
          total + source.length + preferredTranslationTexts(target).reduce((length, text) => length + text.length, 0),
        0,
      ),
    totalRules: glossary.styleRules.length,
    sentRules: rules.size,
  };
}

/**
 * Translates `segments` in one provider request. When the model runs out of output tokens, sends each half instead,
 * in order. Every call, retries and smaller requests included, draws on one budget of `maxRetries + 1` calls.
 */
export async function translateBatch(options: TranslateBatchOptions): Promise<Map<string, string>> {
  return translateBatchPerRequest(options, {});
}

/** How a Core caller runs one batch. Not part of the public API. */
export interface BatchRequestControls {
  /** Instructions for each request's own segments, a smaller one after output exhaustion included. */
  instructionFor?: ((segments: Segment[]) => string | undefined) | undefined;
  /** Each segment's glossary, chosen per group, so every request sends only its own segments' entries. */
  applicable?: ReadonlyMap<string, ApplicableGlossary> | undefined;
  /** The batch's budget, when its corrective resends draw on it too; default a new one of `maxRetries + 1` calls. */
  budget?: AttemptBudget | undefined;
  /** Each reply that parsed, so a smaller request that succeeded is kept when a later one fails. */
  onReply?: ((translations: ReadonlyMap<string, string>) => void) | undefined;
  checkpoints?: Checkpoints | undefined;
}

/** `translateBatch` with `controls`. Not part of the public API. */
export async function translateBatchPerRequest(
  options: TranslateBatchOptions,
  controls: BatchRequestControls,
): Promise<Map<string, string>> {
  const { instructionFor, applicable, onReply, checkpoints } = controls;
  const budget = controls.budget ?? createAttemptBudget(options.maxRetries, options.translator, options.fallbackTranslators);
  return splitOnOutputExhaustion(
    options.segments,
    budget,
    async (segments) => {
      const reply = await sendBatch(
        { ...options, segments, ...(instructionFor === undefined ? {} : { promptInstruction: instructionFor(segments) }) },
        budget,
        applicable,
        checkpoints,
      );
      onReply?.(reply);
      return reply;
    },
    (error) => options.onRetry?.({ attempt: budget.used, totalAttempts: budget.total, error }),
  );
}

/**
 * One request, retried within `budget` unless the error is permanent or output exhaustion. Each call goes to the
 * budget's current model, and an error about that model alone moves it to the next one, which the retry then uses.
 */
async function sendBatch(
  options: TranslateBatchOptions,
  budget: AttemptBudget,
  applicable: ReadonlyMap<string, ApplicableGlossary> | undefined,
  checkpoints: Checkpoints | undefined,
): Promise<Map<string, string>> {
  const {
    segments,
    glossary,
    sourceLocale,
    targetLocale,
    context,
    documentContext,
    promptInstruction,
    callerInstructions,
    onRetry,
    onBatchAttempt,
    retryMinTimeoutMs = 0,
    retryFactor = 2,
    retryRandomize = false,
    signal,
  } = options;
  if (segments.length === 0) return new Map();

  const promptOptions: BatchPromptOptions = {
    segments,
    glossary,
    sourceLocale,
    targetLocale,
    context,
    documentContext,
    promptInstruction,
    callerInstructions,
    matchInflections: options.matchInflections,
    inflectionRules: options.inflectionRules,
  };
  const { systemPrompt, userPrompt, glossaryStats } = buildBatchPromptFor(promptOptions, applicable ?? applicablePerSegment(promptOptions));
  const totalAttempts = budget.total;
  // Set by each failed attempt that moved the batch to the next model, which retries there whatever the error.
  let switchedModel = false;
  const willRetry = (error: unknown) =>
    budget.used < budget.total && (switchedModel || (!isPermanentProviderError(error) && !isOutputExhaustedError(error)));
  // Requests sharing a budget can run at once, so a retry claims its call, and with it its model, as it starts, and
  // stops with the error it would have retried when another request took the last call first.
  let lastError: unknown;
  let answer: Map<string, string> | undefined;

  const runAttempt = async (): Promise<Map<string, string>> => {
    signal?.throwIfAborted();
    if (lastError !== undefined && budget.used >= budget.total) throw lastError;
    const call = takeCall(budget);
    switchedModel = false;
    const { translator } = call;
    const attempt = budget.used;
    const saved = checkpoints === undefined ? undefined : await checkpoints.next(translator.modelId, segments, signal);
    const startedAt = performance.now();
    let response: string | undefined;
    let providerResponse: ProviderResponseInfo | undefined;
    const event = () => ({
      attempt,
      totalAttempts,
      modelId: translator.modelId,
      segments: segments.map((segment) => ({ ...segment })),
      estimatedInputTokens: estimateInputTokens(segments),
      sourceCharacters: segments.reduce((total, segment) => total + segment.text.length, 0),
      systemPrompt,
      userPrompt,
      glossary: glossaryStats,
      ...(providerResponse === undefined ? {} : { providerResponse }),
      durationMs: performance.now() - startedAt,
    });
    let translations: Map<string, string>;
    try {
      if (saved === undefined) {
        response = await translator.translate(systemPrompt, userPrompt, signal, (info) => {
          providerResponse = info;
        });
        translations = parseReply(response, segments);
      } else {
        providerResponse = saved.usage;
        if (saved.answer instanceof Error) throw saved.answer;
        translations = saved.answer;
      }
      if (onBatchAttempt !== undefined) {
        notifyBatchAttempt(onBatchAttempt, {
          ...event(),
          ...(response === undefined ? {} : { response }),
          translations: new Map(translations),
        });
      }
    } catch (thrown) {
      if (onBatchAttempt !== undefined) {
        notifyBatchAttempt(onBatchAttempt, { ...event(), ...(response === undefined ? {} : { response }), error: thrown });
      }
      // A call cut off by cancellation or the deadline has no answer to save, so its checkpoint keeps it as unanswered.
      const isLive = checkpoints !== undefined && saved === undefined && signal?.aborted !== true;
      const error = isLive ? await checkpoints.failed(thrown, providerResponse) : thrown;
      const cancelled = signal?.aborted === true && !isDeadlineExceededError(signal.reason);
      switchedModel = !cancelled && switchModelAfter(budget, call, error, segments.length);
      // A checkpoint wraps an error that must not be retried, only for p-retry to stop. Callers get the error itself.
      const failure = checkpoints !== undefined && error instanceof StopRetrying ? error.originalError : error;
      attachProviderResponse(failure, providerResponse);
      lastError = failure;
      throw error;
    }
    answer = translations;
    if (checkpoints !== undefined && saved === undefined) await checkpoints.answered(translations, providerResponse);
    return translations;
  };

  return pRetry(runAttempt, {
    retries: totalAttempts - budget.used - 1,
    minTimeout: retryMinTimeoutMs,
    factor: retryFactor,
    randomize: retryRandomize,
    ...(signal !== undefined ? { signal } : {}),
    // The next model gets its call without the backoff meant for this one; the budget still counts it.
    shouldConsumeRetry: () => !switchedModel && checkpoints?.replayed() !== true,
    shouldRetry: ({ error }) => willRetry(error),
    onFailedAttempt: ({ error, retriesLeft }) => {
      if (retriesLeft > 0 && willRetry(error) && budget.deadline?.passed() !== true) {
        onRetry?.({ attempt: budget.used, totalAttempts, error });
      }
    },
  }).catch((error: unknown) => {
    // p-retry reports an aborted signal over how the attempt ended. An answer or a final error that came first stands.
    if (!isDeadlineExceededError(error)) throw error;
    if (answer !== undefined) return answer;
    throw lastError !== undefined && !willRetry(lastError) ? lastError : error;
  });
}

/** Server logs read `providerResponse` off the error, to show why a reply failed without the debug trace. */
function attachProviderResponse(error: unknown, info: ProviderResponseInfo | undefined): void {
  if (info !== undefined && error instanceof Error && !Object.hasOwn(error, "providerResponse")) {
    Object.defineProperty(error, "providerResponse", { value: info, enumerable: false });
  }
}

function notifyBatchAttempt(callback: (event: TranslateBatchAttemptEvent) => void, event: TranslateBatchAttemptEvent): void {
  try {
    callback(event);
  } catch {
    // Diagnostics must not change translation behavior.
  }
}
