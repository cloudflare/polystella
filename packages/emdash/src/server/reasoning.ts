import type { ModelPrice } from "@cloudflare/polystella-core";
import { fetchWorkersAIModels, workersAIModelPrice, type WorkersAICatalogSource } from "@cloudflare/polystella-core/providers/workers-ai";

import type { PolystellaEmdashOptions } from "./options.js";
import { environmentCredential, type PluginRouteDependencies } from "./routes/provider.js";

/** Efforts a model accepts, each mapped to the input fields that select it. `"none"` turns thinking off. */
export type ReasoningCapability = ReadonlyMap<string, Readonly<Record<string, unknown>>>;

const CATALOG_TIMEOUT_MS = 5000;
const FAILURE_RETRY_MS = 60_000;
const PRICE_BUDGET_MS = 1000;

// Keyed by provider kind and model only: the Workers AI catalog is the same for every account. Only settled lookups
// are kept: on workerd a request that awaits a promise another request's I/O settles can hang.
const catalogCache = new Map<string, { result: { entry: unknown } | { error: unknown }; expiresAt: number }>();

/**
 * What the model accepts for thinking, from `models.reasoningInput` or the Workers AI catalog.
 * `null` when it has no switch. Throws when the catalog can't be read; a failure is retried after a minute.
 */
export async function reasoningCapability(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  modelId: string,
  dependencies: PluginRouteDependencies,
): Promise<ReasoningCapability | null> {
  const custom = options.models.reasoningInput;
  if (custom !== undefined && Object.hasOwn(custom, modelId)) return new Map(Object.entries(custom[modelId] ?? {}));
  return parseCapability(await catalogEntry(options, env, modelId, dependencies));
}

/**
 * The model's USD list price from `models.prices` or the Workers AI catalog; `undefined` when unknown, unreadable, or
 * slower than a short budget, so a slow catalog never holds up a translation.
 */
export async function modelPrice(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  modelId: string,
  dependencies: PluginRouteDependencies,
): Promise<ModelPrice | undefined> {
  const prices = options.models.prices;
  if (prices !== undefined && Object.hasOwn(prices, modelId)) return prices[modelId];
  try {
    return workersAIModelPrice(await withTimeout(catalogEntry(options, env, modelId, dependencies), PRICE_BUDGET_MS));
  } catch {
    return undefined;
  }
}

/** Test hook: forget cached catalog lookups. */
export function clearReasoningCapabilities(): void {
  catalogCache.clear();
}

async function catalogEntry(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  modelId: string,
  dependencies: PluginRouteDependencies,
): Promise<unknown> {
  const key = `${options.provider.kind}:${modelId}`;
  let cached = catalogCache.get(key);
  if (cached === undefined || cached.expiresAt <= Date.now()) {
    try {
      const entries = await withTimeout(catalogEntries(options, env, modelId, dependencies), CATALOG_TIMEOUT_MS);
      cached = { result: { entry: entries.find((item) => isRecord(item) && item.name === modelId) }, expiresAt: Number.POSITIVE_INFINITY };
    } catch (error) {
      cached = { result: { error }, expiresAt: Date.now() + FAILURE_RETRY_MS };
    }
    catalogCache.set(key, cached);
  }
  if ("error" in cached.result) throw cached.result.error;
  return cached.result.entry;
}

async function catalogEntries(
  options: PolystellaEmdashOptions,
  env: Record<string, unknown> | undefined,
  modelId: string,
  dependencies: PluginRouteDependencies,
): Promise<unknown[]> {
  const provider = options.provider;
  if (provider.kind === "workers-ai-binding") {
    const binding = env?.[provider.binding];
    if (!isModelCatalogBinding(binding)) throw new Error("the Workers AI binding cannot list models");
    return await fetchWorkersAIModels(modelId, { binding });
  }
  // The token may belong to a gateway or another host, so it is never sent to the Cloudflare API.
  if (provider.endpoint !== undefined) return [];
  const accountId = environmentCredential(env, provider.accountIdEnv);
  const apiToken = environmentCredential(env, provider.apiTokenEnv);
  if (accountId === undefined || apiToken === undefined) throw new Error("Workers AI credentials are unavailable");
  return await fetchWorkersAIModels(modelId, { accountId, apiToken, fetchImpl: dependencies.fetchImpl });
}

/** Reads the catalog's `reasoning_effort` property: listed efforts, or a plain on/off switch when thinking isn't mandatory. */
export function parseCapability(entry: unknown): ReasoningCapability | null {
  const properties = isRecord(entry) && Array.isArray(entry.properties) ? entry.properties : [];
  const property: unknown = properties.find((item) => isRecord(item) && item.property_id === "reasoning_effort");
  const value = isRecord(property) ? parseJsonString(property.value) : undefined;
  if (!isRecord(value)) return null;
  const capability = new Map<string, Readonly<Record<string, unknown>>>();
  if (Array.isArray(value.supported_efforts)) {
    for (const effort of value.supported_efforts) {
      if (typeof effort === "string" && effort.length > 0) capability.set(effort, { reasoning_effort: effort });
    }
  }
  if (value.mandatory === false && !capability.has("none")) {
    capability.set("none", { enable_thinking: false });
    if (capability.size === 1) capability.set("on", { enable_thinking: true });
  }
  return capability.size === 0 ? null : capability;
}

/** Catalog property values may arrive as JSON text. */
function parseJsonString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function withTimeout<T>(promise: Promise<T>, milliseconds: number): Promise<T> {
  const signal = AbortSignal.timeout(milliseconds);
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("the Workers AI model catalog timed out")), { once: true });
    promise.then(resolve, reject);
  });
}

function isModelCatalogBinding(value: unknown): value is Extract<WorkersAICatalogSource, { binding: unknown }>["binding"] {
  return isRecord(value) && typeof value.models === "function";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
