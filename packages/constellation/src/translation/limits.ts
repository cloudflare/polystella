/** What one translation request may hold, and how long it may take. */
export interface TranslationLimits {
  /** Bytes in the body. */
  bytes: number;
  /** Milliseconds from the request to its answer. Calls stop a little earlier, and what is finished then is the answer. */
  timeMs: number;
}

export const DEFAULT_TRANSLATION_LIMITS: Readonly<TranslationLimits> = {
  bytes: 250_000,
  // A proxy such as NGINX gives up after 60 s without an answer.
  timeMs: 50_000,
};

/** The end of `timeMs`, kept for checking the last replies and writing the answer. */
const ANSWER_MS = 5_000;
const LAST_CALL_MS = 1_000;
const MIN_TIME_MS = 2 * ANSWER_MS;

/** The deployment's limits, with the defaults for those it leaves out. Throws on a bad one, so it stops the app at startup. */
export function translationLimits(own: Partial<TranslationLimits> = {}): TranslationLimits {
  const limits = { ...DEFAULT_TRANSLATION_LIMITS };
  for (const [name, value] of Object.entries(own) as [string, unknown][]) {
    const key = (Object.keys(limits) as (keyof TranslationLimits)[]).find((k) => k === name);
    if (!key) throw new Error(`[constellation] translationLimits: ${name} is not a limit`);
    if (value === undefined) continue;
    const least = key === "timeMs" ? MIN_TIME_MS : 1;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < least)
      throw new Error(`[constellation] translationLimits: ${key} must be a whole number of at least ${least}`);
    limits[key] = value;
  }
  return limits;
}

/** When a request that came at `startedAt` starts its last call, and when it stops the running ones. */
export function callTimes(startedAt: number, { timeMs }: TranslationLimits): { lastCallAt: number; stopAt: number } {
  const stopAt = startedAt + timeMs - ANSWER_MS;
  return { lastCallAt: stopAt - LAST_CALL_MS, stopAt };
}
