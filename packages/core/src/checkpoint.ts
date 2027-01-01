import pRetry, { AbortError as StopRetrying } from "p-retry";

import type { CatalogTranslationOptions } from "./catalog/translate.js";
import { withDeadline, type Deadline } from "./deadline.js";
import { IncompleteReplyError, isIncompleteReplyError } from "./incomplete-reply.js";
import { confirmsModelUnavailable, ModelUnavailableError } from "./model-unavailable.js";
import { providerErrorInfo, withProviderError, type ProviderErrorInfo } from "./provider-error.js";
import { ProviderTimeoutError } from "./providers/timeout.js";
import type { Segment } from "./segment.js";
import type { TranslateSegmentsOptions } from "./translate-segments.js";
import {
  isOutputExhaustedError,
  isPermanentProviderError,
  OutputExhaustedError,
  PermanentProviderError,
  type ProviderResponseInfo,
} from "./translator.js";
import { runTranslationValidator, type TranslationFinding, type TranslationValidator } from "./validator.js";

/** How a translation is stopped between two provider calls and goes on later, also in another process. */
export interface CheckpointOptions {
  /**
   * Called before each provider call and after each answer, and waited for: the call goes out only once a save is done.
   * Called once more at the end when a `validator` judged the last answer, so that its verdict is kept too.
   * To stop, throw from it. No other call is made, no retry delay is waited for, and the translation throws that error
   * as it is, also with `partialResults`. To stop before a call, save the checkpoint without `unanswered` and then throw:
   * that call never starts, so it must not look lost. With it, or with `continueFrom`, a provider failure's reason is in Core's own
   * words, because a checkpoint never holds the provider's.
   */
  onCheckpoint?: ((checkpoint: TranslationCheckpoint) => void | Promise<void>) | undefined;
  /**
   * The last saved checkpoint, to go on from there. Pass the same input and options with it; only `deadline`, `signal`,
   * `logger`, retry delays, callbacks and `countLostAnswer` may differ. One that doesn't fit throws `CheckpointError`
   * before any provider call.
   */
  continueFrom?: TranslationCheckpoint | undefined;
  /**
   * What to do with the `unanswered` call of `continueFrom`. Default `true`: it counts as a failed call, so the batch
   * never makes more calls than its limit. `false` makes the call again without counting it, also in the outcomes and
   * usage. Either way it stays in the checkpoint as a `lost` call.
   */
  countLostAnswer?: boolean | undefined;
}

/**
 * Where a translation is, as plain JSON data. It holds translated text, rejected answers included, and the validator's
 * findings, but no key, prompt or provider error text. `calls` and `unanswered` can be read, such as to count the calls
 * made; save it all as it is.
 */
export interface TranslationCheckpoint {
  version: 1;
  /** Hash of the input and options, so that a checkpoint of another translation is refused. */
  input: string;
  /** Every provider call made so far, in order, except `unanswered`. */
  calls: EndedCall[];
  /** The validator's findings, one list per run. */
  findings: TranslationFinding[][];
  /** The call that is about to start. In a saved checkpoint it means the process ended before its answer was saved. */
  unanswered?: CheckpointCall | undefined;
}

/** One provider call: its model and the segments it carries. Catalog messages are numbered, as `catalog:0`. */
export interface CheckpointCall {
  modelId: string;
  segmentIds: string[];
}

/** A provider call that ended in one of three ways: with `translations`, with a `failure`, or with its answer `lost`. */
export interface EndedCall extends CheckpointCall {
  usage?: Partial<Record<TokenCount, number>> | undefined;
  /** In the order of `segmentIds`. */
  translations?: string[] | undefined;
  failure?: CheckpointFailure | undefined;
  /** The process ended before the answer was saved. Whether the call counted is what `countLostAnswer` said when going on. */
  lost?: "counted" | "not-counted" | undefined;
}

/** What Core needs to know about a failed call to go on as it did then. */
export interface CheckpointFailure {
  type: (typeof FAILURE_TYPES)[number];
  /** The translator can't be asked again after it, as after an error that isn't about the network. */
  noRetry?: true | undefined;
  /** In Core's own words. */
  message: string;
  modelUnavailable?: true | undefined;
  /** For `output-exhausted`. */
  maxTokens?: number | undefined;
  segmentId?: string | undefined;
  providerError?: ProviderErrorInfo | undefined;
}

/** `continueFrom` can't be used: it is damaged, of another version, or from another input or other options. No provider call was made. */
export class CheckpointError extends Error {
  constructor(reason: string) {
    super(`[polystella] can't continue from this checkpoint: ${reason}`);
    this.name = "CheckpointError";
  }
}

const VERSION = 1;
const FAILURE_TYPES = ["permanent", "output-exhausted", "incomplete-reply", "other"] as const;
const TOKEN_COUNTS = ["inputTokens", "cachedInputTokens", "outputTokens", "reasoningTokens"] as const;
type TokenCount = (typeof TOKEN_COUNTS)[number];

const LOST: CheckpointFailure = { type: "other", message: "[polystella] the answer to this provider call was lost" };
const OTHER_REQUESTS = "its calls are not the ones this input and these options lead to";

/** A saved answer, given back in place of a provider call. */
interface SavedAnswer {
  usage: ProviderResponseInfo | undefined;
  answer: Map<string, string> | Error;
}

/**
 * The calls of one translation. Going on runs the same code again and gives it the saved answers first, so the calls
 * used, the place in the fallback chain, splits and corrections follow from them. Not part of the public API.
 */
export interface Checkpoints {
  /** Whether saved answers are left. The deadline waits for them, since taking them costs nothing and keeps finished work. */
  readonly replaying: () => boolean;
  /** Whether the last answer was a saved one: its retry needs no delay, and its events were already reported. */
  readonly replayed: () => boolean;
  /** The saved answer to the next call, or `undefined` once the caller let a real one start. */
  next(modelId: string, segments: readonly Segment[], signal: AbortSignal | undefined): Promise<SavedAnswer | undefined>;
  /** Saves the answer to the call `next` let start. */
  answered(translations: ReadonlyMap<string, string>, usage: ProviderResponseInfo | undefined): Promise<void>;
  /** Saves that this call failed, and returns the error a later run will see for it. */
  failed(error: unknown, usage: ProviderResponseInfo | undefined): Promise<Error>;
}

type Hooks = Pick<CatalogTranslationOptions, "signal" | "onRetry" | "onBatchAttempt" | "validator">;

type FingerprintedOptions = Pick<
  CatalogTranslationOptions,
  | "translator"
  | "fallbackTranslators"
  | "maxRetries"
  | "sourceLocale"
  | "targetLocale"
  | "glossary"
  | "matchInflections"
  | "inflectionRules"
  | "context"
  | "documentContext"
  | "callerInstructions"
  | "messageSyntax"
  | "inputTokenBudget"
  | "maxSegmentsPerBatch"
  | "maxPromptTokens"
> &
  Pick<TranslateSegmentsOptions, "promptInstruction" | "glossaryContext">;

/** Runs `run` until `deadline`, with checkpoints when the caller asked for them. `hooks` replace the caller's own options then. */
export async function withCheckpoints<T>(
  { onCheckpoint, continueFrom, countLostAnswer = true, deadline }: CheckpointOptions & { deadline?: number | undefined },
  options: FingerprintedOptions & Hooks,
  input: unknown,
  run: (hooks: Hooks, running: Deadline | undefined, checkpoints: Checkpoints | undefined) => Promise<T>,
): Promise<T> {
  if (onCheckpoint === undefined && continueFrom === undefined) {
    return withDeadline(deadline, options.signal, (running) => run({}, running, undefined));
  }
  const fingerprint = await fingerprintOf(options, input);
  const calls: EndedCall[] = [];
  const findings: TranslationFinding[][] = [];
  if (continueFrom !== undefined) {
    const saved = readCheckpoint(continueFrom, fingerprint);
    calls.push(...saved.calls);
    findings.push(...saved.findings);
    if (saved.unanswered !== undefined) calls.push({ ...saved.unanswered, lost: countLostAnswer ? "counted" : "not-counted" });
  }

  // Whatever ends the translation from here aborts it like a cancellation, which no retry or partial result holds up.
  const stop = new AbortController();
  // Kept apart from the abort reason, which can't be `undefined`.
  let stopped: { error: unknown } | undefined;
  const stopWith = (error: unknown): unknown => {
    stopped = { error };
    stop.abort(error);
    return error;
  };
  let takenCalls = 0;
  // A lost call that didn't count is passed over, so the same request takes what came after it.
  const nextSaved = (index = takenCalls): number => (calls[index]?.lost === "not-counted" ? nextSaved(index + 1) : index);
  let running: Deadline | undefined;
  let takenFindings = 0;
  let validatorFailed = false;
  let unsavedFindings = false;
  let replayed = false;
  let current: CheckpointCall = { modelId: "", segmentIds: [] };

  const save = async (unanswered?: CheckpointCall): Promise<void> => {
    if (onCheckpoint === undefined) return;
    try {
      const checkpoint: TranslationCheckpoint = {
        version: VERSION,
        input: fingerprint,
        calls,
        findings,
        ...(unanswered === undefined ? {} : { unanswered }),
      };
      await onCheckpoint(structuredClone(checkpoint));
      unsavedFindings = false;
    } catch (error) {
      throw stopWith(error);
    }
  };
  const add = async (call: EndedCall): Promise<void> => {
    calls.push(call);
    takenCalls = calls.length;
    await save();
  };
  const checkpoints: Checkpoints = {
    replaying: () => nextSaved() < calls.length,
    replayed: () => replayed,
    async next(modelId, segments, signal) {
      const segmentIds = segments.map(({ id }) => id);
      const position = nextSaved();
      const isThisRequest = (call: EndedCall) =>
        call.modelId === modelId &&
        call.segmentIds.length === segmentIds.length &&
        call.segmentIds.every((id, index) => id === segmentIds[index]);
      if (!calls.slice(takenCalls, position + 1).every(isThisRequest)) throw stopWith(new CheckpointError(OTHER_REQUESTS));
      takenCalls = position;
      const saved = calls[position];
      if (saved !== undefined) {
        takenCalls += 1;
        replayed = true;
        const { usage, translations, failure = LOST } = saved;
        // Out of time, the caller wants what was accepted, which a permanent error that ended the translation would hide.
        // A lost answer is no provider error: without time to ask again, it is only late.
        const isOpen = failure.type === "permanent" || saved.lost !== undefined;
        if (isOpen && running?.passed() === true) return { usage, answer: running.error };
        const answer =
          translations === undefined
            ? restoreFailure(failure, modelId)
            : new Map(segmentIds.map((id, index) => [id, translations[index] ?? ""]));
        return { usage, answer };
      }
      if (takenFindings < findings.length) throw stopWith(new CheckpointError(OTHER_REQUESTS));
      replayed = false;
      current = { modelId, segmentIds };
      await save(current);
      // Reads the clock: a save that blocked, such as a synchronous store, holds the deadline's timer back.
      running?.passed();
      if (signal?.aborted === true) {
        // Cancelled or out of time while saving, so the call never starts and must not look lost.
        await save();
        throw signal.reason;
      }
      return undefined;
    },
    answered: (translations, usage) =>
      add({ ...current, ...usageField(usage), translations: current.segmentIds.map((id) => translations.get(id) ?? "") }),
    async failed(error, usage) {
      const failure = await describeFailure(error);
      const { modelId } = current;
      await add({ ...current, ...usageField(usage), failure });
      return restoreFailure(failure, modelId);
    },
  };

  const { signal, onRetry, onBatchAttempt, validator } = options;
  // Runs without a validator too, so that one added or left out later changes no verdict already saved.
  const runValidator: TranslationValidator = async (checked) => {
    const saved = findings[takenFindings];
    if (saved !== undefined) {
      const ids = new Set(checked.translations.map(({ segment }) => segment.id));
      if (saved.some(({ id }) => !ids.has(id))) throw stopWith(new CheckpointError(OTHER_REQUESTS));
    }
    // The same answer can be judged differently the next time, which would undo what was accepted, so it is judged once.
    // Once out of time, only part of the answers may be here. A saved verdict would then let the others through unjudged.
    const inTime = running?.passed() !== true;
    try {
      const found = saved ?? (await runTranslationValidator(validator ?? (() => []), checked)).map(savedFinding);
      if (saved === undefined && inTime) {
        findings.push(found);
        unsavedFindings = validator !== undefined;
      }
      takenFindings += 1;
      return found;
    } catch (error) {
      validatorFailed = true;
      throw error;
    }
  };
  const hooks: Hooks = {
    signal: signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]),
    onRetry: onRetry && ((event) => (replayed ? undefined : onRetry(event))),
    onBatchAttempt: onBatchAttempt && ((event) => (replayed ? undefined : onBatchAttempt(event))),
    validator: runValidator,
  };
  const checkAllTaken = (): void => {
    // A validator that throws ends the translation early, which says nothing about whether the checkpoint fits.
    if (validatorFailed) return;
    // Out of time, a lost call that didn't count was never asked for again, so nothing can tell whether it fits.
    const leftCalls = running?.passed() === true ? checkpoints.replaying() : takenCalls < calls.length;
    if (leftCalls || takenFindings < findings.length) throw new CheckpointError(OTHER_REQUESTS);
  };
  const finish = async (): Promise<void> => {
    checkAllTaken();
    if (!unsavedFindings || validatorFailed) return;
    await save();
    signal?.throwIfAborted();
  };
  const runUntil = (until: Deadline | undefined): Promise<T> => {
    running = until;
    return run(hooks, until, checkpoints);
  };
  let result: T;
  try {
    result = await withDeadline(deadline, hooks.signal, runUntil, checkpoints.replaying);
  } catch (error) {
    if (stopped !== undefined) throw stopped.error;
    // An error from before the first call, such as an invalid deadline, says nothing about the checkpoint.
    if (signal?.aborted !== true && takenCalls > 0) await finish();
    throw error;
  }
  if (stopped !== undefined) throw stopped.error;
  await finish();
  return result;
}

/** Hash of everything that shapes the requests and Core's checks. */
async function fingerprintOf(options: FingerprintedOptions, input: unknown): Promise<string> {
  const data = [
    input,
    [options.translator, ...(options.fallbackTranslators ?? [])].map(({ modelId }) => modelId),
    options.maxRetries,
    options.sourceLocale,
    options.targetLocale,
    options.glossary,
    options.matchInflections,
    options.inflectionRules,
    options.context,
    options.documentContext,
    options.promptInstruction,
    options.callerInstructions,
    options.inputTokenBudget,
    options.maxPromptTokens,
    options.messageSyntax,
    options.maxSegmentsPerBatch,
    // Left out when it isn't set, so checkpoints saved before the option existed still fit.
    ...(options.glossaryContext === undefined
      ? []
      : [options.glossaryContext.map((group) => group.map(({ id, text, markup }) => [id, text, markup]))]),
  ];
  // Key order counts too: a prompt lists the glossary's terms in their order.
  // JSON has no `Infinity`, and would write it like a limit that isn't set.
  const text = JSON.stringify(data, (_key, value: unknown) =>
    typeof value === "number" && !Number.isFinite(value) ? String(value) : value,
  );
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function usageField(info: ProviderResponseInfo | undefined): Pick<EndedCall, "usage"> {
  const counts = TOKEN_COUNTS.flatMap((name) => (isCount(info?.[name]) ? [[name, info[name]] as const] : []));
  return counts.length === 0 ? {} : { usage: Object.fromEntries(counts) };
}

function savedFinding({ id, severity, message, rule }: TranslationFinding): TranslationFinding {
  return { id, severity, message, ...(rule === undefined ? {} : { rule }) };
}

/** Keeps how Core reacts to `error`, and never its text, which can quote the provider or a key. */
async function describeFailure(thrown: unknown): Promise<CheckpointFailure> {
  let error = thrown;
  while (error instanceof StopRetrying) error = error.originalError;
  const providerError = providerErrorInfo(error);
  const common = {
    message: describeInOwnWords(error, providerError),
    ...((await isRetriable(thrown)) ? {} : { noRetry: true as const }),
    ...(confirmsModelUnavailable(error) ? { modelUnavailable: true as const } : {}),
    ...(providerError === undefined ? {} : { providerError }),
  };
  if (isPermanentProviderError(error)) return { type: "permanent", ...common };
  if (isOutputExhaustedError(error)) {
    const { maxTokens, segmentId } = error;
    return {
      type: "output-exhausted",
      ...common,
      ...(isCount(maxTokens) ? { maxTokens } : {}),
      ...(segmentId === undefined ? {} : { segmentId }),
    };
  }
  if (isIncompleteReplyError(error)) return { type: "incomplete-reply", ...common };
  return { type: "other", ...common };
}

/** p-retry gives up on its own `AbortError`, a `TypeError` that isn't about the network and a value that isn't an error. Only it can tell. */
async function isRetriable(error: unknown): Promise<boolean> {
  let retriable = false;
  const probe = pRetry(() => Promise.reject(error), {
    retries: 1,
    minTimeout: 0,
    shouldRetry: () => {
      retriable = true;
      return false;
    },
  });
  await probe.catch(() => undefined);
  return retriable;
}

function describeInOwnWords(error: unknown, info: ProviderErrorInfo | undefined): string {
  if (isIncompleteReplyError(error) || error instanceof ProviderTimeoutError) return error.message.split("\n", 1)[0] ?? "";
  const details = [
    info?.kind,
    info?.status === undefined ? undefined : `status ${info.status}`,
    info?.code === undefined ? undefined : `code ${info.code}`,
  ].filter((detail) => detail !== undefined);
  return `[polystella] the provider call failed${details.length === 0 ? "" : ` (${details.join(", ")})`}`;
}

function restoreFailure(failure: CheckpointFailure, modelId: string): Error {
  const { type, message, maxTokens, segmentId, providerError } = failure;
  const options = failure.modelUnavailable === true ? { cause: new ModelUnavailableError(modelId) } : undefined;
  const error =
    type === "permanent"
      ? new PermanentProviderError(message, options)
      : type === "output-exhausted"
        ? new OutputExhaustedError({ modelId, maxTokens, segmentId }, options)
        : type === "incomplete-reply"
          ? new IncompleteReplyError(message, options)
          : new Error(message, options);
  if (providerError !== undefined) withProviderError(error, providerError);
  return failure.noRetry === true ? new StopRetrying(error) : error;
}

function readCheckpoint(value: unknown, fingerprint: string): TranslationCheckpoint {
  if (!isRecord(value) || value.version === undefined) throw new CheckpointError("it is damaged");
  if (value.version !== VERSION) throw new CheckpointError("its version is unknown");
  if (!isCheckpoint(value)) throw new CheckpointError("it is damaged");
  if (value.input !== fingerprint) throw new CheckpointError("it belongs to another input or other options");
  return value;
}

function isCheckpoint(value: Record<string, unknown>): value is Record<string, unknown> & TranslationCheckpoint {
  return (
    isText(value.input) &&
    isListOf(value.calls, isEndedCall) &&
    isListOf(value.findings, (findings) => isListOf(findings, isFinding)) &&
    isOptional(value.unanswered, isCall)
  );
}

function isCall(value: unknown): value is Record<string, unknown> & CheckpointCall {
  return isRecord(value) && isText(value.modelId) && isListOf(value.segmentIds, isText) && value.segmentIds.length > 0;
}

function isEndedCall(value: unknown): boolean {
  if (!isCall(value) || !isOptional(value.usage, isUsage)) return false;
  const { translations, failure, lost, segmentIds } = value;
  if ([translations, failure, lost].filter((end) => end !== undefined).length !== 1) return false;
  if (lost !== undefined) return lost === "counted" || lost === "not-counted";
  if (failure !== undefined) return isFailure(failure);
  return isListOf(translations, (text) => isText(text) && text !== "") && translations.length === segmentIds.length;
}

function isUsage(value: unknown): boolean {
  return isRecord(value) && TOKEN_COUNTS.every((name) => isOptional(value[name], isCount));
}

function isFailure(value: unknown): boolean {
  return (
    isRecord(value) &&
    FAILURE_TYPES.some((type) => type === value.type) &&
    isText(value.message) &&
    isOptional(value.noRetry, (noRetry) => noRetry === true) &&
    isOptional(value.modelUnavailable, (unavailable) => unavailable === true) &&
    isOptional(value.maxTokens, isCount) &&
    isOptional(value.segmentId, isText) &&
    isOptional(value.providerError, isSavedProviderError)
  );
}

function isSavedProviderError(value: unknown): boolean {
  return (
    isRecord(value) &&
    providerErrorInfo({ providerError: value }) !== undefined &&
    isOptional(value.status, isCount) &&
    isOptional(value.code, isText) &&
    isOptional(value.retryAfterMs, isCount)
  );
}

function isFinding(value: unknown): boolean {
  return (
    isRecord(value) &&
    isText(value.id) &&
    (value.severity === "advisory" || value.severity === "blocking") &&
    isText(value.message) &&
    isOptional(value.rule, isText)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isListOf(value: unknown, check: (item: unknown) => boolean): value is unknown[] {
  return Array.isArray(value) && value.every(check);
}

const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const isOptional = (value: unknown, check: (value: unknown) => boolean): boolean => value === undefined || check(value);
