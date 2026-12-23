import type { Deadline } from "./deadline.js";
import { confirmsModelUnavailable } from "./model-unavailable.js";
import type { Segment } from "./segment.js";
import { isOutputExhaustedError, OutputExhaustedError, type Translator } from "./translator.js";

/**
 * Provider calls one batch may make: its first call, retries, the smaller requests sent after output exhaustion and
 * corrective resends. The calls go to the models of its fallback chain in turn.
 */
export interface AttemptBudget {
  readonly total: number;
  used: number;
  /** The fallback chain: the main translator, then each fallback translator, in order. */
  readonly chain: readonly [Translator, ...Translator[]];
  /** Position in `chain` of the model the next call goes to, and the calls that model has made. */
  model: number;
  modelCalls: number;
  /** The Core call's deadline: no call is counted once it passes, and no model in `chain` is waited for beyond it. */
  readonly deadline?: Deadline | undefined;
}

/** Calls a model with another after it in the chain makes before the next one takes over: its first and one retry. */
const CALLS_PER_FALLBACK_MODEL = 2;

/** `maxRetries + 1` calls, at least one. Splitting a batch shares this budget and never resets it. */
export function createAttemptBudget(
  maxRetries: number | undefined,
  translator: Translator,
  fallbackTranslators: readonly Translator[] = [],
  deadline?: Deadline | undefined,
): AttemptBudget {
  const guard = (model: Translator): Translator => deadline?.guard(model) ?? model;
  return {
    total: Math.max(1, (maxRetries ?? 0) + 1),
    used: 0,
    chain: [guard(translator), ...fallbackTranslators.map(guard)],
    model: 0,
    modelCalls: 0,
    deadline,
  };
}

/** One call counted on a budget: the model it goes to and that model's position in the chain. */
export interface ChainCall {
  translator: Translator;
  position: number;
}

/** Counts one call and returns the model it goes to; the last model in the chain takes every call left. Throws past the deadline. */
export function takeCall(budget: AttemptBudget): ChainCall {
  budget.deadline?.throwIfPassed();
  if (budget.modelCalls >= CALLS_PER_FALLBACK_MODEL && budget.model < budget.chain.length - 1) {
    budget.model += 1;
    budget.modelCalls = 0;
  }
  budget.used += 1;
  budget.modelCalls += 1;
  return { translator: budget.chain[budget.model] ?? budget.chain[0], position: budget.model };
}

/**
 * Moves the batch past the model `call` went to when `error` is about that model alone: the provider confirmed the
 * model is unavailable, or one segment ran out of output tokens on its own. True when a later model takes the next
 * call, also when a request sharing the budget already moved it.
 */
export function switchModelAfter(budget: AttemptBudget, call: ChainCall, error: unknown, segmentCount: number): boolean {
  if (!confirmsModelUnavailable(error) && !(isOutputExhaustedError(error) && segmentCount === 1)) return false;
  if (budget.model === call.position && call.position < budget.chain.length - 1) {
    budget.model += 1;
    budget.modelCalls = 0;
  }
  return call.position < budget.model;
}

/**
 * Sends `segments` with `send`, which counts its calls on `budget`. When the model runs out of output tokens, sends
 * each half instead, in order, while the budget has a call left for each. One segment that still runs out stops
 * with an error naming it; a spent budget stops with the exhaustion error.
 */
export async function splitOnOutputExhaustion(
  segments: Segment[],
  budget: AttemptBudget,
  send: (segments: Segment[]) => Promise<Map<string, string>>,
  onSplit?: ((error: OutputExhaustedError) => void) | undefined,
): Promise<Map<string, string>> {
  try {
    return await send(segments);
  } catch (error) {
    if (!isOutputExhaustedError(error)) throw error;
    const [only] = segments;
    if (only !== undefined && segments.length === 1) {
      if (error.segmentId !== undefined) throw error;
      throw new OutputExhaustedError({ modelId: error.modelId, maxTokens: error.maxTokens, segmentId: only.id }, { cause: error });
    }
    if (budget.total - budget.used < 2) throw error;
    budget.deadline?.throwIfPassed();
    onSplit?.(error);
    const middle = Math.ceil(segments.length / 2);
    const translations = new Map<string, string>();
    for (const half of [segments.slice(0, middle), segments.slice(middle)]) {
      if (budget.used >= budget.total) throw error;
      for (const [id, text] of await splitOnOutputExhaustion(half, budget, send, onSplit)) translations.set(id, text);
    }
    return translations;
  }
}
