import { MAX_BODY_BYTES } from "../server/http.js";
import { TranslationRequestError } from "./request.js";

/** What one translation request may hold, and how long it may take. */
export interface TranslationLimits {
  /** Bytes in the body. At most 16 MB, the app's cap on every body. */
  bytes: number;
  /** Lists and objects inside each other, in JSON, YAML, TOML and catalogs. */
  depth: number;
  /**
   * Everything in that data, and in the selected fields of front matter: lists, objects, texts, numbers and the rest. A YAML
   * alias counts in full wherever it is used.
   */
  values: number;
  /** Target locales. */
  locales: number;
  /** Texts to translate. */
  texts: number;
  /** Texts times target locales. */
  translations: number;
  /** Bytes of the texts to translate, times target locales. Not for catalogs, whose messages finish faster. */
  documentBytes: number;
  /** Estimated tokens in the prompts of a first try, for all target locales together. For catalogs with very long messages. */
  inputTokens: number;
  /**
   * Milliseconds from when the app starts on the request to its answer, with signing in and every read; on Node that is once the
   * body is there. Calls stop a little earlier, and what is finished then is the answer.
   */
  timeMs: number;
  /** Milliseconds an answer is kept for retries with its `Idempotency-Key`, from when the request finished. 1 hour to 30 days. */
  replayMs: number;
  /** Bytes of all these answers together, in the whole installation. One that finds no room isn't kept. */
  replayBytes: number;
}

const HOUR_MS = 3_600_000;

export const DEFAULT_TRANSLATION_LIMITS: Readonly<TranslationLimits> = {
  bytes: 250_000,
  depth: 32,
  values: 25_000,
  locales: 30,
  texts: 1_000,
  translations: 1_000,
  documentBytes: 50_000,
  inputTokens: 250_000,
  // A proxy such as NGINX gives up after 60 s without an answer.
  timeMs: 50_000,
  replayMs: HOUR_MS,
  replayBytes: 100_000_000,
};

/** The end of `timeMs`, kept for checking the last replies and writing the answer. */
const ANSWER_MS = 5_000;
const LAST_CALL_MS = 1_000;
const MIN_TIME_MS = 2 * ANSWER_MS;

/** The limits with a range of their own. The others go from 1 to any whole number. */
const RANGES: Partial<Record<keyof TranslationLimits, { least?: number; most?: number }>> = {
  bytes: { most: MAX_BODY_BYTES },
  timeMs: { least: MIN_TIME_MS, most: 24 * HOUR_MS },
  replayMs: { least: HOUR_MS, most: 30 * 24 * HOUR_MS },
};

/** The deployment's limits, with the defaults for those it leaves out. Throws on a bad one, so it stops the app at startup. */
export function translationLimits(own: Partial<TranslationLimits> = {}): TranslationLimits {
  const limits = { ...DEFAULT_TRANSLATION_LIMITS };
  for (const [name, value] of Object.entries(own) as [string, unknown][]) {
    const key = (Object.keys(limits) as (keyof TranslationLimits)[]).find((k) => k === name);
    if (!key) throw new Error(`[constellation] translationLimits: ${name} is not a limit`);
    if (value === undefined) continue;
    const { least = 1, most = Number.MAX_SAFE_INTEGER } = RANGES[key] ?? {};
    if (typeof value !== "number" || !Number.isInteger(value) || value < least || value > most)
      throw new Error(`[constellation] translationLimits: ${key} must be a whole number from ${least} to ${most}`);
    limits[key] = value;
  }
  return limits;
}

/** When a request that came at `startedAt` starts its last call, and when it stops the running ones, or its setup. */
export function callTimes(startedAt: number, { timeMs }: TranslationLimits): { lastCallAt: number; stopAt: number } {
  const stopAt = startedAt + timeMs - ANSWER_MS;
  return { lastCallAt: stopAt - LAST_CALL_MS, stopAt };
}

/** Refuses a request that has more than `most` of something, which is counted no further than that. */
export function checkSize(size: number, most: number, what: string): void {
  if (size > most) throw new TranslationRequestError("REQUEST_TOO_LARGE", `The request has more than ${most} ${what}. Split the content`);
}

/** Refuses a request that is over the deployment's limit `name`. */
export function checkLimit(
  limits: TranslationLimits,
  name: keyof TranslationLimits,
  size: number,
  what: string,
  advice = "Send fewer target locales, or split the content",
): void {
  if (size > limits[name])
    throw new TranslationRequestError(
      "REQUEST_TOO_LARGE",
      `The request has ${size} ${what}, and at most ${limits[name]} are allowed (${name}). ${advice}`,
    );
}
