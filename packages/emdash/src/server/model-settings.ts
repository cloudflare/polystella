import { modelAcceptsTemperature } from "@cloudflare/polystella-core/providers";
import { PluginRouteError } from "emdash";

import {
  DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_MAX_TOKENS,
  MAX_TEMPERATURE,
  MAX_TIMEOUT_MS,
  MIN_MAX_TOKENS,
  MIN_TIMEOUT_MS,
  type BatchJobSettings,
  type ModelSettingLimits,
} from "../contracts.js";
import type { PolystellaEmdashOptions } from "./options.js";
import type { ProviderModelSettings } from "./routes/provider.js";

/** The settings an administrator or a job may change besides the model; `null` keeps the one below. */
export interface ModelSettingValues {
  maxTokens: number | null;
  temperature: number | null;
  timeoutMs: number | null;
  firstTokenTimeoutMs: number | null;
  idleTimeoutMs: number | null;
}

const TIMEOUT_KEYS = ["timeoutMs", "firstTokenTimeoutMs", "idleTimeoutMs"] as const;

/** The deployment's `provider.limits`, with PolyStella's ceiling for each one it leaves out. */
export function modelSettingLimits(options: PolystellaEmdashOptions): ModelSettingLimits {
  const limits = options.provider.limits;
  return {
    maxTokens: limits?.maxTokens ?? MAX_MAX_TOKENS,
    temperature: limits?.temperature ?? MAX_TEMPERATURE,
    timeoutMs: limits?.timeoutMs ?? MAX_TIMEOUT_MS,
    firstTokenTimeoutMs: limits?.firstTokenTimeoutMs ?? MAX_TIMEOUT_MS,
    idleTimeoutMs: limits?.idleTimeoutMs ?? MAX_TIMEOUT_MS,
  };
}

/** What each setting is when neither an administrator nor a job sets it. */
export function deploymentModelSettings(options: PolystellaEmdashOptions): {
  temperature: number | null;
  timeoutMs: number;
  firstTokenTimeoutMs: number;
  idleTimeoutMs: number;
} {
  const { provider } = options;
  return {
    temperature: provider.temperature ?? null,
    timeoutMs: provider.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    firstTokenTimeoutMs: provider.firstTokenTimeoutMs ?? DEFAULT_FIRST_TOKEN_TIMEOUT_MS,
    idleTimeoutMs: provider.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
  };
}

/** Whether `maxTokens` is a whole number from PolyStella's floor up to the deployment's limit. */
function isMaxTokens(options: PolystellaEmdashOptions, value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_MAX_TOKENS && value <= modelSettingLimits(options).maxTokens;
}

function isTemperature(options: PolystellaEmdashOptions, value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= modelSettingLimits(options).temperature;
}

function isTimeout(options: PolystellaEmdashOptions, key: (typeof TIMEOUT_KEYS)[number], value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= MIN_TIMEOUT_MS && value <= modelSettingLimits(options)[key];
}

/** Stored values the deployment's limits now exclude, or that are malformed, fall back to the next layer. */
export function parseStoredModelSettings(options: PolystellaEmdashOptions, stored: Record<string, unknown>): ModelSettingValues {
  return {
    maxTokens: isMaxTokens(options, stored.maxTokens) ? stored.maxTokens : null,
    temperature: isTemperature(options, stored.temperature) ? stored.temperature : null,
    timeoutMs: isTimeout(options, "timeoutMs", stored.timeoutMs) ? stored.timeoutMs : null,
    firstTokenTimeoutMs: isTimeout(options, "firstTokenTimeoutMs", stored.firstTokenTimeoutMs) ? stored.firstTokenTimeoutMs : null,
    idleTimeoutMs: isTimeout(options, "idleTimeoutMs", stored.idleTimeoutMs) ? stored.idleTimeoutMs : null,
  };
}

/**
 * Validates the settings in a request, each `null` or inside the deployment's limits. `prefix` names the fields in
 * errors, and `models` are the ones the temperature will reach.
 */
export function readModelSettings(
  options: PolystellaEmdashOptions,
  input: Record<string, unknown>,
  prefix: string,
  models: readonly string[],
): ModelSettingValues {
  const limits = modelSettingLimits(options);
  const read = (key: keyof ModelSettingValues): unknown => (input[key] === undefined || input[key] === null ? null : input[key]);

  const maxTokens = read("maxTokens");
  if (maxTokens !== null && !isMaxTokens(options, maxTokens)) {
    throw PluginRouteError.badRequest(`${prefix}maxTokens must be null or an integer from ${MIN_MAX_TOKENS} to ${limits.maxTokens}`);
  }
  const temperature = read("temperature");
  if (temperature !== null && !isTemperature(options, temperature)) {
    throw PluginRouteError.badRequest(`${prefix}temperature must be null or a number from 0 to ${limits.temperature}`);
  }
  if (temperature !== null) assertTemperatureAccepted(models, `${prefix}temperature`);
  const timeouts = Object.fromEntries(
    TIMEOUT_KEYS.map((key) => {
      const value = read(key);
      if (value !== null && !isTimeout(options, key, value)) {
        throw PluginRouteError.badRequest(`${prefix}${key} must be null or an integer from ${MIN_TIMEOUT_MS} to ${limits[key]}`);
      }
      return [key, value];
    }),
  ) as Pick<ModelSettingValues, (typeof TIMEOUT_KEYS)[number]>;
  return { maxTokens, temperature, ...timeouts };
}

/** Refuses a temperature before any translation when one of `models` rejects it. */
export function assertTemperatureAccepted(models: readonly string[], label: string): void {
  const refused = models.find((model) => !modelAcceptsTemperature(model));
  if (refused !== undefined) {
    throw PluginRouteError.badRequest(
      `${label}: model "${refused}" does not accept a temperature; remove the temperature or choose another model`,
    );
  }
}

/** A job's settings as stored, with what the deployment's limits now exclude dropped: a limit may be lowered while a job is queued. */
export function storedJobModelSettings(options: PolystellaEmdashOptions, job: Partial<BatchJobSettings> | null): ModelSettingValues {
  return parseStoredModelSettings(options, { ...job });
}

/** The job's temperature and timeouts, else the administrator's; a setting neither sets is left to the deployment's `provider`. */
export function layerModelSettings(stored: ModelSettingValues, job: ModelSettingValues): ProviderModelSettings {
  return {
    temperature: job.temperature ?? stored.temperature ?? undefined,
    timeoutMs: job.timeoutMs ?? stored.timeoutMs ?? undefined,
    firstTokenTimeoutMs: job.firstTokenTimeoutMs ?? stored.firstTokenTimeoutMs ?? undefined,
    idleTimeoutMs: job.idleTimeoutMs ?? stored.idleTimeoutMs ?? undefined,
  };
}
