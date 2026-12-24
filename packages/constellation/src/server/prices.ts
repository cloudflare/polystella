import { type ModelPrice, modelPriceProblem } from "@cloudflare/polystella-core";
import { type WorkersAICatalogSource, workersAIPriceLookup } from "@cloudflare/polystella-core/providers";

import type { ModelCatalog } from "../models.js";
import { createGate } from "../translation/gate.js";
import { MAX_PRICE } from "./parse.js";
import { errorDetail } from "./request-log.js";
import type { SqlDatabase, SqlStatement } from "./sql.js";
import { claimPriceRefresh, finishPriceRefresh, loadModelPrices, loadPriceRefresh, saveModelPrices } from "./store.js";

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
  /** "screen", "workers-ai", or "models.dev/" and the provider id. */
  source: string;
  price: ModelPrice;
}

const WORKERS_AI = "workers-ai";
const MODELS_DEV = "models.dev";
const MODELS_DEV_URL = "https://models.dev/api.json";
/** The file is about 7.5 MB. One much larger could take the memory of the other requests in the same Worker. */
const MODELS_DEV_MAX_BYTES = 12_000_000;
/** The source of a price entered on the Models screen. A refresh never writes it. */
export const SCREEN = "screen";
const CODE = "code";
const HOUR_MS = 3_600_000;
/** From the start of one refresh to the next refetch. Longer than a refresh takes, so it also keeps two from running at once. */
const REFETCH_PAUSE_MS = 60_000;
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
  if (Math.max(inputPerMillion, outputPerMillion, cachedInputPerMillion ?? 0) > MAX_PRICE) return undefined;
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

/** Where a model's price comes from. */
export interface PriceOrigin {
  model: string;
  /** "screen", "code", "workers-ai", or "models.dev/" and the provider id. */
  source: string;
  /** When it was entered or last read; null for one in the code. */
  updatedAt: string | null;
}

export interface ModelPrices {
  /** Whether there is anything to refetch. */
  refetchable: boolean;
  /**
   * The deployment's models with the prices known now, and their origins. It reads the database only, never a price source.
   * When that fails it leaves the stored prices out, or throws with `strict`.
   */
  priced(options?: { strict: boolean }): Promise<{ catalog: ModelCatalog; from: PriceOrigin[] }>;
  /** Starts a refresh when one is due, and returns at once. Nothing it does can fail the request it runs after. */
  refreshWhenDue(): void;
  /**
   * Refreshes now and waits for it, unless one started in the last minute. `also` is written with the prices. `failed` names
   * the sources that couldn't be read, whose last prices stay.
   */
  refetch(also: (failed: string[]) => SqlStatement): Promise<{ failed: string[] } | { waitSeconds: number; updated: boolean }>;
}

/**
 * Prices for `catalog`: the one entered on the Models screen, else its own, else those stored from `sources`, which are
 * read again once a day, or an hour after a failure. The database decides who refreshes, so all copies of an app share one
 * refresh and its result.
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

  /** The sources that failed, or undefined when it isn't this caller's turn. */
  async function refresh(refetch?: { also: (failed: string[]) => SqlStatement }): Promise<string[] | undefined> {
    const now = Date.now();
    const startedBefore = refetch && now - REFETCH_PAUSE_MS;
    // Due again in an hour already, in case this one fails or a Worker stops it halfway.
    if (!(await claimPriceRefresh(db, { asked, now, next: now + HOUR_MS, startedBefore }))) return undefined;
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
      ...(refetch ? [refetch.also([...failed.keys()])] : []),
    ]);
    for (const [from, kind] of failed) console.error(`Couldn't read model prices from ${from}: ${kind}. The last ones stay`);
    return [...failed.keys()];
  }

  /** Lets `work` go on after the answer, or after its caller has left. */
  function keepAlive(work: Promise<unknown>): void {
    try {
      sources.waitUntil?.(work);
    } catch (error) {
      console.error(`modelPrices.waitUntil failed: ${errorDetail(error)}`);
    }
  }

  return {
    refetchable: reads.length > 0,
    async priced({ strict } = { strict: false }) {
      const stored = await loadModelPrices(db).catch((error: unknown) => {
        if (strict) throw error;
        console.error(`Couldn't read the stored model prices: ${errorDetail(error)}`);
        return [];
      });
      const from: PriceOrigin[] = [];
      const available = catalog.available.map((m) => {
        const storedFrom = (source: string) => stored.find((p) => p.model === m.id && p.source === source);
        const found =
          storedFrom(SCREEN) ??
          (m.price ? { source: CODE, price: m.price, updatedAt: null } : names.flatMap((source) => storedFrom(source) ?? [])[0]);
        if (!found) return m;
        from.push({ model: m.id, source: found.source, updatedAt: found.updatedAt });
        return { ...m, price: found.price };
      });
      return { catalog: { ...catalog, available }, from };
    },
    refreshWhenDue() {
      if (reads.length === 0) return;
      keepAlive(refresh().catch((error: unknown) => console.error(`Couldn't refresh the model prices: ${errorDetail(error)}`)));
    },
    async refetch(also) {
      const work = refresh({ also });
      // The caller gets this error, so the copy kept alive mustn't report it a second time.
      keepAlive(work.catch(() => undefined));
      const failed = await work;
      if (failed) return { failed };
      const last = await loadPriceRefresh(db, asked);
      const wait = last ? last.started + REFETCH_PAUSE_MS - Date.now() : 0;
      return {
        waitSeconds: Math.min(Math.max(Math.ceil(wait / 1000), 1), REFETCH_PAUSE_MS / 1000),
        // Only a refresh without failures puts the next one more than an hour after its start.
        updated: last !== undefined && last.next - last.started > HOUR_MS,
      };
    },
  };
}
