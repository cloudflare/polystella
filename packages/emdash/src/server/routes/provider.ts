import type { Translator } from "@cloudflare/polystella-core";
import {
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
  type WorkersAIBindingRun,
  type WorkersAIInput,
} from "@cloudflare/polystella-core/providers/workers-ai";
import { PluginRouteError, type LogAccess } from "emdash";

import { DEFAULT_MAX_TOKENS, DEFAULT_TIMEOUT_MS } from "../../contracts.js";
import { codeModelParams, type PolystellaEmdashOptions } from "../options.js";
import { isRecord } from "./validators.js";

/** Minimal EmDash runtime surface for revision-guarded single-entry saves. */
export interface ContentWriteRuntime {
  handleContentGet(
    collection: string,
    id: string,
    locale?: string,
  ): Promise<
    | {
        success: true;
        data?: {
          item?: { id: string; slug: string | null; status: string; locale: string | null; data: Record<string, unknown> };
          _rev?: string | undefined;
        };
      }
    | { success: false; error?: { code: string; message: string } | undefined }
  >;
  handleContentCreate(
    collection: string,
    body: {
      data: Record<string, unknown>;
      /** SEO panel values, only for collections with SEO enabled. */
      seo?: Record<string, unknown>;
      slug: string | null;
      locale: string;
      translationOf: string;
      authorId?: string;
    },
  ): Promise<
    | {
        success: true;
        data?: {
          item: { id: string; slug: string | null; status: string; locale: string | null; data?: Record<string, unknown> };
          _rev?: string | undefined;
        };
      }
    | { success: false; error: { code: string; message: string } }
  >;
  handleContentUpdate(
    collection: string,
    id: string,
    body: {
      data: Record<string, unknown>;
      /** SEO panel values, applied immediately even on a published entry. */
      seo?: Record<string, unknown>;
      _rev: string;
      locale: string;
      actor?: { id: string; role: number };
    },
  ): Promise<
    | {
        success: true;
        data?: {
          item?: { id: string; slug: string | null; status: string; locale: string | null; data?: Record<string, unknown> };
          _rev?: string | undefined;
        };
        saved?: { rev?: string | undefined } | undefined;
      }
    | { success: false; error: { code: string; message: string } }
  >;
  /** Publishes a saved entry, passing the save's `_rev` and `actor` so EmDash checks revisions and room holds. */
  handleContentPublish(
    collection: string,
    id: string,
    options?: { _rev?: string; actor?: { id: string; role: number } },
  ): Promise<{ success: true } | { success: false; error?: { code: string; message: string } | undefined }>;
}

export interface PluginRouteDependencies {
  getEnv(): Promise<Record<string, unknown> | undefined>;
  now(): Date;
  fetchImpl?: typeof fetch | undefined;
  /** Astro locale code → content locale path. Defaults to EmDash's i18n config. */
  localeAliases?: (() => Record<string, string>) | undefined;
  /** Runs a callback with EmDash's runtime for revision-guarded writes. Defaults to lazy-importing `emdash/middleware`. */
  withContentRuntime?: (<T>(run: (runtime: ContentWriteRuntime) => Promise<T>) => Promise<T>) | undefined;
  /** Total deadline in ms for one synchronous `translate-entry` call; defaults to `SYNC_TRANSLATE_TIMEOUT_MS`. */
  syncTranslateTimeoutMs?: number | undefined;
}

export interface ProviderModelSettings {
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  firstTokenTimeoutMs?: number | undefined;
  idleTimeoutMs?: number | undefined;
}

export function createTranslator(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  modelId: string,
  locale: string,
  log: LogAccess,
  dependencies: PluginRouteDependencies,
  maxTokens: number = options.provider.maxTokens ?? DEFAULT_MAX_TOKENS,
  /** The admin's thinking choice for this model; its keys win over `models.params` and the code default. */
  thinkingParams?: Readonly<Record<string, unknown>> | undefined,
  /** What an administrator or a job set; each setting left out comes from the deployment's `provider`. */
  modelSettings: ProviderModelSettings = {},
): Translator {
  const provider = options.provider;
  const params = translatorParams(options, modelId, locale, thinkingParams);
  const { stream } = provider;
  const temperature = modelSettings.temperature ?? provider.temperature;
  const timeoutMs = modelSettings.timeoutMs ?? provider.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const firstTokenTimeoutMs = modelSettings.firstTokenTimeoutMs ?? provider.firstTokenTimeoutMs;
  const idleTimeoutMs = modelSettings.idleTimeoutMs ?? provider.idleTimeoutMs;
  if (provider.kind === "workers-ai-binding") {
    const binding = env?.[provider.binding];
    if (!isWorkersAIBinding(binding)) {
      log.error("PolyStella Workers AI binding is unavailable", { binding: provider.binding });
      throw new PluginRouteError("AI_BINDING_UNAVAILABLE", "PolyStella's Workers AI binding is unavailable", 503);
    }
    return createWorkersAIBindingTranslator({
      modelId,
      maxTokens,
      params,
      temperature,
      timeoutMs,
      stream,
      firstTokenTimeoutMs,
      idleTimeoutMs,
      run: workersRun(binding),
    });
  }

  const accountId = environmentCredential(env, provider.accountIdEnv);
  const apiToken = environmentCredential(env, provider.apiTokenEnv);
  if (accountId === undefined || apiToken === undefined) {
    log.error("PolyStella Workers AI HTTP credentials are unavailable", {
      accountIdEnv: provider.accountIdEnv,
      apiTokenEnv: provider.apiTokenEnv,
    });
    throw new PluginRouteError("AI_CREDENTIALS_UNAVAILABLE", "PolyStella's Workers AI credentials are unavailable", 503);
  }
  return createWorkersAIHttpTranslator({
    accountId,
    apiToken,
    modelId,
    maxTokens,
    params,
    temperature,
    timeoutMs,
    stream,
    firstTokenTimeoutMs,
    idleTimeoutMs,
    ...(provider.endpoint === undefined ? {} : { endpoint: provider.endpoint }),
    ...(dependencies.fetchImpl === undefined ? {} : { fetchImpl: dependencies.fetchImpl }),
  });
}

/** The extra Workers AI input for `modelId` in `locale`: `models.params`, the locale's code default, then the admin's choice. */
export function translatorParams(
  options: PolystellaEmdashOptions,
  modelId: string,
  locale: string,
  thinkingParams: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  const baseParams = codeModelParams(options, modelId, locale);
  return thinkingParams === undefined ? baseParams : withThinking(baseParams, thinkingParams);
}

export function environmentCredential(env: Record<string, unknown> | undefined, name: string): string | undefined {
  const value = env?.[name];
  return typeof value === "string" && value.length > 0 && value.trim() === value ? value : undefined;
}

function workersRun(binding: WorkersAIBinding): WorkersAIBindingRun {
  return async (modelId, input) => await binding.run(modelId, input);
}

interface WorkersAIBinding {
  run(modelId: string, input: WorkersAIInput): unknown;
}

function isWorkersAIBinding(value: unknown): value is WorkersAIBinding {
  return typeof value === "object" && value !== null && "run" in value && typeof value.run === "function";
}

/** Layers the admin's thinking input over `models.params`, so the thinking switch is set once, by the admin. */
export function withThinking(
  base: Readonly<Record<string, unknown>> | undefined,
  thinking: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const baseKwargs = isRecord(base?.chat_template_kwargs) ? base.chat_template_kwargs : undefined;
  const thinkingKwargs = isRecord(thinking.chat_template_kwargs) ? thinking.chat_template_kwargs : undefined;
  const merged: Record<string, unknown> = { ...base, ...thinking };
  const kwargs: Record<string, unknown> = { ...baseKwargs, ...thinkingKwargs };
  const switchInKwargs = thinkingKwargs !== undefined && Object.hasOwn(thinkingKwargs, "enable_thinking");
  if (Object.hasOwn(thinking, "enable_thinking")) delete kwargs.enable_thinking;
  else if (switchInKwargs) delete merged.enable_thinking;
  else if (thinking.reasoning_effort !== "none") {
    // An effort only works with thinking on, so the code's "off" yields to it.
    if (merged.enable_thinking === false) delete merged.enable_thinking;
    if (kwargs.enable_thinking === false) delete kwargs.enable_thinking;
  }
  if (Object.keys(kwargs).length > 0) merged.chat_template_kwargs = kwargs;
  else delete merged.chat_template_kwargs;
  return merged;
}
