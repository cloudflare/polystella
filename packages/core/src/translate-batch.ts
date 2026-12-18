import pRetry from "p-retry";

import { estimateInputTokens } from "./batch.js";
import { selectGlossaryForText, type Glossary, type GlossaryInflectionRules, type GlossaryStats } from "./glossary.js";
import { createAttemptBudget, splitOnOutputExhaustion, type AttemptBudget } from "./output-exhaustion.js";
import { buildPrompt, parseResponse, type BuiltPrompt } from "./prompt.js";
import type { Segment } from "./segment.js";
import { isOutputExhaustedError, isPermanentProviderError, type ProviderResponseInfo, type Translator } from "./translator.js";

/** Options for translating and validating one provider request. */
export interface TranslateBatchOptions {
  translator: Translator;
  segments: Segment[];
  glossary: Glossary;
  sourceLocale: string;
  targetLocale: string;
  context?: string | undefined;
  documentContext?: string | undefined;
  promptInstruction?: string | undefined;
  /** See `GlossaryMatchOptions`. Not part of the glossary, so it doesn't change glossary hashes. */
  matchInflections?: boolean | undefined;
  /** See `GlossaryMatchOptions`. Not part of the glossary, so it doesn't change glossary hashes. */
  inflectionRules?: GlossaryInflectionRules | undefined;
  /** Default 0. The batch may make `maxRetries + 1` provider calls, smaller requests after output exhaustion included. */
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
  /** The glossary terms this batch's prompt carried, out of all of them. */
  glossary: GlossaryStats;
  /** What the provider reported about the reply, when it reports anything. */
  providerResponse?: ProviderResponseInfo | undefined;
  response?: string | undefined;
  translations?: Map<string, string> | undefined;
  durationMs: number;
  error?: unknown;
}

/** The prompt one batch sends: only the glossary terms that appear in its segments or document context. */
export function buildBatchPrompt(
  options: Pick<
    TranslateBatchOptions,
    | "segments"
    | "glossary"
    | "sourceLocale"
    | "targetLocale"
    | "context"
    | "documentContext"
    | "promptInstruction"
    | "matchInflections"
    | "inflectionRules"
  >,
): BuiltPrompt & { glossaryStats: GlossaryStats } {
  const text = [...options.segments.map((segment) => segment.text), options.documentContext ?? ""].join("\n");
  const selected = selectGlossaryForText(options.glossary, text, {
    matchInflections: options.matchInflections,
    sourceLocale: options.sourceLocale,
    inflectionRules: options.inflectionRules,
  });
  return { ...buildPrompt({ ...options, glossary: selected.glossary }), glossaryStats: selected.stats };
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
  /** The batch's budget, when its corrective resends draw on it too; default a new one of `maxRetries + 1` calls. */
  budget?: AttemptBudget | undefined;
  /** Each reply that parsed, so a smaller request that succeeded is kept when a later one fails. */
  onReply?: ((translations: ReadonlyMap<string, string>) => void) | undefined;
}

/** `translateBatch` with `controls`. Not part of the public API. */
export async function translateBatchPerRequest(
  options: TranslateBatchOptions,
  controls: BatchRequestControls,
): Promise<Map<string, string>> {
  const { instructionFor, budget = createAttemptBudget(options.maxRetries), onReply } = controls;
  return splitOnOutputExhaustion(
    options.segments,
    budget,
    async (segments) => {
      const reply = await sendBatch(
        { ...options, segments, ...(instructionFor === undefined ? {} : { promptInstruction: instructionFor(segments) }) },
        budget,
      );
      onReply?.(reply);
      return reply;
    },
    (error) => options.onRetry?.({ attempt: budget.used, totalAttempts: budget.total, error }),
  );
}

/** One request, retried within `budget` unless the error is permanent or output exhaustion. */
async function sendBatch(options: TranslateBatchOptions, budget: AttemptBudget): Promise<Map<string, string>> {
  const {
    translator,
    segments,
    glossary,
    sourceLocale,
    targetLocale,
    context,
    documentContext,
    promptInstruction,
    onRetry,
    onBatchAttempt,
    retryMinTimeoutMs = 0,
    retryFactor = 2,
    retryRandomize = false,
    signal,
  } = options;
  if (segments.length === 0) return new Map();

  const { systemPrompt, userPrompt, glossaryStats } = buildBatchPrompt({
    segments,
    glossary,
    sourceLocale,
    targetLocale,
    context,
    documentContext,
    promptInstruction,
    matchInflections: options.matchInflections,
    inflectionRules: options.inflectionRules,
  });
  const expectedIds = segments.map((segment) => segment.id);
  const totalAttempts = budget.total;
  // Requests sharing a budget can run at once, so each retry rechecks it rather than trusting `retries` alone.
  const willRetry = (error: unknown) => !isPermanentProviderError(error) && !isOutputExhaustedError(error) && budget.used < budget.total;

  const runAttempt = async (): Promise<Map<string, string>> => {
    signal?.throwIfAborted();
    budget.used += 1;
    const attempt = budget.used;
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
    try {
      response = await translator.translate(systemPrompt, userPrompt, signal, (info) => {
        providerResponse = info;
      });
      const translations = parseResponse(response, expectedIds);
      if (onBatchAttempt !== undefined) notifyBatchAttempt(onBatchAttempt, { ...event(), response, translations: new Map(translations) });
      return translations;
    } catch (error) {
      if (onBatchAttempt !== undefined) {
        notifyBatchAttempt(onBatchAttempt, { ...event(), ...(response === undefined ? {} : { response }), error });
      }
      throw attachProviderResponse(error, providerResponse);
    }
  };

  return pRetry(runAttempt, {
    retries: totalAttempts - budget.used - 1,
    minTimeout: retryMinTimeoutMs,
    factor: retryFactor,
    randomize: retryRandomize,
    ...(signal !== undefined ? { signal } : {}),
    shouldRetry: ({ error }) => willRetry(error),
    onFailedAttempt: ({ error, retriesLeft }) => {
      if (retriesLeft > 0 && willRetry(error)) {
        onRetry?.({ attempt: budget.used, totalAttempts, error });
      }
    },
  });
}

/** Server logs read `providerResponse` off the error, to show why a reply failed without the debug trace. */
function attachProviderResponse(error: unknown, info: ProviderResponseInfo | undefined): unknown {
  if (info !== undefined && error instanceof Error && !Object.hasOwn(error, "providerResponse")) {
    Object.defineProperty(error, "providerResponse", { value: info, enumerable: false });
  }
  return error;
}

function notifyBatchAttempt(callback: (event: TranslateBatchAttemptEvent) => void, event: TranslateBatchAttemptEvent): void {
  try {
    callback(event);
  } catch {
    // Diagnostics must not change translation behavior.
  }
}
