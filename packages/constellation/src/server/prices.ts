import { type ModelPrice, modelPriceProblem } from "@cloudflare/polystella-core";
import { type WorkersAICatalogSource, workersAIPriceLookup } from "@cloudflare/polystella-core/providers";

import type { ModelCatalog } from "../models.js";
import { createGate } from "../translation/gate.js";
import { errorDetail } from "./request-log.js";
import type { SqlDatabase } from "./sql.js";
import { claimPriceRefresh, finishPriceRefresh, loadModelPrices, saveModelPrices } from "./store.js";

/** Where prices come from for models without one in `models`. The first source that knows a model gives its price. */
export interface ModelPriceSources {
  /** Reads the Workers AI model catalog, through the `AI` binding or with an account token. */
  workersAI?: WorkersAICatalogSource | undefined;
  /** models.dev provider ids, such as `["anthropic"]`: sellers price the same model differently, and the first that has it counts. */
  modelsDev?: string[] | undefined;
  /** On Workers, `waitUntil` from `cloudflare:workers`: it keeps a refresh running after the answer. Node needs none. */
  waitUntil?: ((work: Promise<unknown>) => void) | undefined;
}

export interface StoredPrice {
  model: string;
  /** "workers-ai", or "models.dev/" and the provider id. */
  source: string;
  price: ModelPrice;
}

const WORKERS_AI = "workers-ai";
const MODELS_DEV = "models.dev";
const MODELS_DEV_URL = "https://models.dev/api.json";
/** The file is about 7.5 MB. One much larger could take the memory of the other requests in the same Worker. */
const MODELS_DEV_MAX_BYTES = 12_000_000;
const MAX_PER_MILLION = 10_000;
const HOUR_MS = 3_600_000;
/** Below the 30 seconds a Worker gets after its answer. */
const REFRESH_TIMEOUT_MS = 20_000;
/** A Worker has six connections, and the web app and translations need some too. */
const MAX_READS_AT_ONCE = 5;

/** One read, of one or more sources. */
interface PriceRead {
  from: string;
  prices: (signal: AbortSignal) => Promise<StoredPrice[]>;
}

const property = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;

/** `price` when it can be used. Price lists write 0 and 0 for "part of a subscription", which would make every estimate $0. */
function usablePrice(price: Record<keyof ModelPrice, unknown>): ModelPrice | undefined {
  if (modelPriceProblem(price) !== undefined) return undefined;
  const { inputPerMillion, outputPerMillion, cachedInputPerMillion } = price as ModelPrice;
  if (inputPerMillion === 0 && outputPerMillion === 0) return undefined;
  if (Math.max(inputPerMillion, outputPerMillion, cachedInputPerMillion ?? 0) > MAX_PER_MILLION) return undefined;
  return { inputPerMillion, outputPerMillion, ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }) };
}

/** The models.dev price file, or an error once it is larger than any it has been. */
async function modelsDevFile(signal: AbortSignal): Promise<unknown> {
  const response = await fetch(MODELS_DEV_URL, { signal, redirect: "manual" });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  let bytes = 0;
  const capped = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
    transform(chunk, controller) {
      bytes += chunk.byteLength;
      if (bytes > MODELS_DEV_MAX_BYTES) controller.error(new Error("The price file is too large"));
      else controller.enqueue(chunk);
    },
  });
  return new Response(response.body.pipeThrough(capped)).json();
}

/** Prices for `models` from each of `providers`. Tiers are left out: they start above the longest prompt Core sends. */
async function modelsDevPrices(providers: string[], models: string[], signal: AbortSignal): Promise<StoredPrice[]> {
  const file = await modelsDevFile(signal);
  return providers.flatMap((provider) => {
    const sold = property(property(file, provider), "models");
    if (sold === undefined) console.error(`models.dev has no provider "${provider}", so it gives no prices`);
    return models.flatMap((model) => {
      const cost = property(property(sold, model), "cost");
      const price = usablePrice({
        inputPerMillion: property(cost, "input"),
        outputPerMillion: property(cost, "output"),
        cachedInputPerMillion: property(cost, "cache_read"),
      });
      return price ? [{ model, source: `${MODELS_DEV}/${provider}`, price }] : [];
    });
  });
}

/** What went wrong, as a fixed name: a price source's own words never reach the log. */
function errorKind(error: unknown): string {
  if (!(error instanceof Error)) return "other";
  if (error.name === "TimeoutError") return "timeout";
  const status = /HTTP (\d{3})$/.exec(error.message)?.[1];
  return status === undefined ? "other" : `http_${status}`;
}

/** Rejects when `signal` aborts, for a read that can't be stopped, such as a binding's. */
const aborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error), { once: true }));

function checkSources({ workersAI, modelsDev, waitUntil }: ModelPriceSources): void {
  const fail = (message: string): never => {
    throw new Error(`[constellation] modelPrices: ${message}`);
  };
  const text = (value: unknown): boolean => typeof value === "string" && value.trim() !== "";
  if (workersAI !== undefined) {
    const usable =
      "binding" in workersAI ? typeof workersAI.binding?.models === "function" : text(workersAI.accountId) && text(workersAI.apiToken);
    if (!usable) fail("workersAI needs the AI binding, or an accountId and an apiToken");
  }
  if (modelsDev !== undefined && !(Array.isArray(modelsDev) && modelsDev.every(text)))
    fail('modelsDev must list models.dev provider ids, such as ["anthropic"]');
  if (waitUntil !== undefined && typeof waitUntil !== "function") fail("waitUntil must be a function");
}

export interface ModelPrices {
  /** The deployment's models with the prices known now. It reads the database only, never a price source. */
  priced(): Promise<ModelCatalog>;
  /** Starts a refresh when one is due, and returns at once. Nothing it does can fail the request it runs after. */
  refreshWhenDue(): void;
}

/**
 * Prices for `catalog`: its own, else those stored from `sources`, which are read again once a day, or an hour after a
 * failure. The database decides who refreshes, so all copies of an app share one refresh and its result.
 */
export function modelPrices(db: SqlDatabase, catalog: ModelCatalog, sources: ModelPriceSources): ModelPrices {
  checkSources(sources);
  const { workersAI, modelsDev = [] } = sources;
  const models = catalog.available.filter((m) => m.price === undefined).map((m) => m.id);
  const names = [...(workersAI ? [WORKERS_AI] : []), ...modelsDev.map((provider) => `${MODELS_DEV}/${provider}`)];
  // The key of the refresh, so a new model or source is fetched at once, and two versions running during a deploy don't
  // keep making each other's prices due.
  const asked = JSON.stringify({ sources: names, models });

  const reads: PriceRead[] = [];
  if (workersAI) {
    const lookup = workersAIPriceLookup(workersAI);
    for (const model of models)
      reads.push({
        from: WORKERS_AI,
        prices: async () => {
          const found = await lookup(model);
          const price = found && usablePrice({ cachedInputPerMillion: undefined, ...found });
          return price ? [{ model, source: WORKERS_AI, price }] : [];
        },
      });
  }
  if (modelsDev.length > 0 && models.length > 0)
    reads.push({ from: MODELS_DEV, prices: (signal) => modelsDevPrices(modelsDev, models, signal) });

  async function refresh(): Promise<void> {
    const now = Date.now();
    // Due again in an hour already, in case this one fails or a Worker stops it halfway.
    if (!(await claimPriceRefresh(db, { asked, now, next: now + HOUR_MS }))) return;
    const signal = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
    const stopped = aborted(signal);
    const failed = new Map<string, string>();
    const enter = createGate(MAX_READS_AT_ONCE);
    const found = await Promise.all(
      reads.map(({ from, prices }) =>
        Promise.race([enter(signal).then((leave) => prices(signal).finally(leave)), stopped]).catch((error: unknown) => {
          failed.set(from, errorKind(error));
          return [];
        }),
      ),
    );
    const at = Date.now();
    await db.batch([
      saveModelPrices(found.flat(), at),
      ...(failed.size === 0 ? [finishPriceRefresh({ asked, next: at + 24 * HOUR_MS })] : []),
    ]);
    for (const [from, kind] of failed) console.error(`Couldn't read model prices from ${from}: ${kind}. The last ones stay`);
  }

  return {
    async priced() {
      if (models.length === 0 || names.length === 0) return catalog;
      const stored = await loadModelPrices(db).catch((error: unknown) => {
        console.error(`Couldn't read the stored model prices: ${errorDetail(error)}`);
        return [];
      });
      const priceOf = (model: string): ModelPrice | undefined =>
        names.flatMap((source) => stored.find((p) => p.model === model && p.source === source)?.price ?? [])[0];
      return { ...catalog, available: catalog.available.map((m) => (m.price ? m : { ...m, price: priceOf(m.id) })) };
    },
    refreshWhenDue() {
      if (reads.length === 0) return;
      const work = refresh().catch((error: unknown) => console.error(`Couldn't refresh the model prices: ${errorDetail(error)}`));
      try {
        sources.waitUntil?.(work);
      } catch (error) {
        console.error(`modelPrices.waitUntil failed: ${errorDetail(error)}`);
      }
    },
  };
}
