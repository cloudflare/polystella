import { PermanentProviderError } from "../translator.js";

import type { StreamDeadlines } from "./stream.js";

/** Temperature and deadlines every provider factory takes. Unset, each keeps its model group's default below. */
export interface ModelSettingsOptions {
  /** Sampling temperature. Default: not sent, so the model uses its own. */
  temperature?: number | undefined;
  /** Stop waiting after this many milliseconds and throw `ProviderTimeoutError`. Default: no limit, or 600,000 for a streamed reply. */
  timeoutMs?: number | undefined;
  /** For a streamed reply: throw `ProviderTimeoutError` when no token arrives this many milliseconds after the request. Default 60,000. */
  firstTokenTimeoutMs?: number | undefined;
  /** For a streamed reply: throw `ProviderTimeoutError` when this many milliseconds pass between tokens. Default 30,000. */
  idleTimeoutMs?: number | undefined;
}

/**
 * Defaults by model group: Workers AI DeepSeek and GLM stream under these deadlines; Anthropic streams under them once
 * a first-token or idle deadline is set; every other reply comes whole with no deadline. Temperature is never sent unset.
 */
const STREAM_DEFAULTS: StreamDeadlines = { firstTokenMs: 60_000, idleMs: 30_000, totalMs: 600_000 };

// Claude 4.7 and later take only the default temperature, with the `anthropic-version: 2023-06-01` PolyStella sends:
// https://platform.claude.com/docs/en/api/migration-2026-10-21#sampling-parameters-are-removed
const CLAUDE_WITH_TEMPERATURE = /^claude-(?:instant-|2|3-|(?:opus|sonnet|haiku)-4(?:-[0-6])?(?:-\d{8}|-latest)?$)/;

/**
 * Whether `modelId` accepts a `temperature` setting, so a host can refuse one before building a translator. Claude
 * models before 4.7 take 0 to 1; later ones refuse it. Every Workers AI chat model schema documents it
 * (https://developers.cloudflare.com/workers-ai/models/).
 */
export function modelAcceptsTemperature(modelId: string): boolean {
  return !modelId.startsWith("claude-") || CLAUDE_WITH_TEMPERATURE.test(modelId);
}

/** Throws a `PermanentProviderError` before any call when `modelId` refuses `temperature` or it is out of range. */
export function checkTemperature(provider: string, modelId: string, temperature: number | undefined, maximum = Infinity): void {
  if (temperature === undefined) return;
  if (!modelAcceptsTemperature(modelId)) {
    throw new PermanentProviderError(
      `[polystella] ${provider} model "${modelId}" does not accept a temperature; remove temperature for this model`,
    );
  }
  if (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > maximum) {
    const range = maximum === Infinity ? "0 or more" : `from 0 to ${maximum}`;
    throw new PermanentProviderError(`[polystella] ${provider} temperature must be a number ${range}`);
  }
}

/** Throws when a deadline that is set is not a positive number of milliseconds. */
export function checkDeadlines(provider: string, options: ModelSettingsOptions): void {
  const { timeoutMs, firstTokenTimeoutMs, idleTimeoutMs } = options;
  for (const [name, ms] of Object.entries({ firstTokenTimeoutMs, idleTimeoutMs, timeoutMs })) {
    if (ms !== undefined && !(ms > 0)) throw new Error(`[polystella] ${provider} ${name} must be a positive number of milliseconds`);
  }
}

/** The deadlines for a streamed reply, defaults filling what `options` leave unset. */
export function streamDeadlines(options: ModelSettingsOptions): StreamDeadlines {
  const { firstTokenTimeoutMs = STREAM_DEFAULTS.firstTokenMs, idleTimeoutMs = STREAM_DEFAULTS.idleMs } = options;
  return { firstTokenMs: firstTokenTimeoutMs, idleMs: idleTimeoutMs, totalMs: options.timeoutMs ?? STREAM_DEFAULTS.totalMs };
}
