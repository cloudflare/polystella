import type { Segment } from "./segment.js";
import { isOutputExhaustedError, OutputExhaustedError } from "./translator.js";

/** Provider calls one batch may make: its first call, retries and the smaller requests sent after output exhaustion. */
export interface AttemptBudget {
  readonly total: number;
  used: number;
}

/** `maxRetries + 1` calls, at least one. Splitting a batch shares this budget and never resets it. */
export function createAttemptBudget(maxRetries: number | undefined): AttemptBudget {
  return { total: Math.max(1, (maxRetries ?? 0) + 1), used: 0 };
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
