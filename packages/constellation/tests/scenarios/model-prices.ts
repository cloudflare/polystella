// Web APIs only: tests/model-prices.test.ts runs this on the source with SQLite, and tests/workerd/model-prices.test.ts on the
// built package with D1. Every price source is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPrice } from "@cloudflare/polystella-core";
import type {
  Constellation,
  ConstellationOptions,
  ConstellationState,
  SnapshotStore,
  SqlDatabase,
  createConstellation,
} from "../../src/server/index.js";

export interface ModelPricesHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
}

const ADMIN = "inger@example.com";
const HOUR = 3_600_000;
const SECRET = "SOURCE-WORDS token 1234";
const POST = { method: "POST", headers: { "content-type": "application/json" } };
const usd = (inputPerMillion: number, outputPerMillion: number, cachedInputPerMillion?: number): ModelPrice => ({
  inputPerMillion,
  outputPerMillion,
  ...(cachedInputPerMillion === undefined ? {} : { cachedInputPerMillion }),
});

/** A Workers AI catalog entry. */
const entry = (name: string, input: number, output: number) => ({
  name,
  properties: [
    {
      property_id: "price",
      value: [
        { unit: "per M input tokens", price: input, currency: "USD" },
        { unit: "per M output tokens", price: output, currency: "USD" },
      ],
    },
  ],
});
/** A models.dev file with one provider per key, each selling models at `cost`. */
const file = (providers: Record<string, Record<string, unknown>>) =>
  Object.fromEntries(
    Object.entries(providers).map(([id, models]) => [
      id,
      { id, models: Object.fromEntries(Object.entries(models).map(([model, cost]) => [model, { id: model, cost }])) },
    ]),
  );

export function defineModelPricesScenario(host: ModelPricesHost, where: string): void {
  describe(`model prices ${where}`, () => {
    let db: SqlDatabase;
    let snapshots: SnapshotStore;
    let user: { email: string } | null;
    let refreshes: Promise<unknown>[];
    let printed: ReturnType<typeof vi.spyOn>;
    /** What the made-up Workers AI catalog holds, or how it fails. */
    let catalog: (search: string) => Promise<unknown>;
    let searches: string[];
    let downloads: string[];
    let modelsDev: () => Response | Promise<Response>;

    const binding = {
      models: ({ search }: { search: string }) => {
        searches.push(search);
        return catalog(search);
      },
    };
    const waitUntil = (work: Promise<unknown>): void => void refreshes.push(work);

    beforeEach(async () => {
      ({ db, snapshots } = host.storage());
      user = { email: ADMIN };
      [refreshes, searches, downloads] = [[], [], []];
      catalog = async () => [entry("alpha", 1, 2), entry("beta", 3, 4)];
      modelsDev = () => Response.json(file({}));
      printed = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.stubGlobal("fetch", async (input: string) => {
        downloads.push(input);
        return modelsDev();
      });
      // D1 keeps its rows between tests.
      await build({}).fetch(new Request("https://constellation.test/api/state"));
      await db.batch([{ sql: "DELETE FROM model_prices" }, { sql: "DELETE FROM model_price_refreshes" }]);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    const build = (options: Partial<ConstellationOptions>): Constellation =>
      host.createConstellation({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => user,
        models: { available: [{ id: "alpha" }, { id: "beta" }] },
        log: () => {},
        ...options,
      });
    const settle = async (): Promise<void> => void (await Promise.all(refreshes));
    /** The prices the app answers with, before any refresh this read starts. */
    async function pricesOf(app: Constellation): Promise<Record<string, ModelPrice | undefined>> {
      const response = await app.fetch(new Request("https://constellation.test/api/state"));
      expect(response.status).toBe(200);
      const { models } = (await response.json()) as ConstellationState;
      return Object.fromEntries((models?.available ?? []).map((m) => [m.id, m.price]));
    }
    /** The prices once a refresh this app starts is over. */
    async function refreshed(app: Constellation): Promise<Record<string, ModelPrice | undefined>> {
      await pricesOf(app);
      await settle();
      return pricesOf(app);
    }
    const makeDue = () => db.batch([{ sql: "UPDATE model_price_refreshes SET next_at = '2020-01-01T00:00:00.000Z'" }]);
    /** How long after its start the last refresh made the next one due, in hours. */
    async function nextAfter(): Promise<number> {
      const [row] = await db.all("SELECT started_at, next_at FROM model_price_refreshes");
      return Math.round((Date.parse(String(row?.next_at)) - Date.parse(String(row?.started_at))) / HOUR);
    }
    const lines = (): string => printed.mock.calls.flat().join("\n");

    it("reads each price once a day, after the answer, and every app on the database gets it", async () => {
      const app = build({ modelPrices: { workersAI: { binding }, waitUntil } });
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
      await settle();
      expect(await pricesOf(app)).toEqual({ alpha: usd(1, 2), beta: usd(3, 4) });
      expect(await refreshed(build({ modelPrices: { workersAI: { binding }, waitUntil } }))).toEqual({ alpha: usd(1, 2), beta: usd(3, 4) });
      expect(searches.sort()).toEqual(["alpha", "beta"]);
      expect(await nextAfter()).toBe(24);

      catalog = async () => [entry("alpha", 5, 6)];
      await makeDue();
      // A model the catalog no longer lists keeps its last price.
      expect(await refreshed(app)).toEqual({ alpha: usd(5, 6), beta: usd(3, 4) });
      expect(lines()).toBe("");
    });

    it("lets one of several requests that find a refresh due do it", async () => {
      const apps = [1, 2, 3].map(() => build({ modelPrices: { workersAI: { binding }, waitUntil } }));
      await Promise.all(apps.map(pricesOf));
      await settle();
      expect(refreshes).toHaveLength(3);
      expect(searches).toHaveLength(2);
    });

    it("prefers the code's price, then Workers AI, then models.dev providers in order", async () => {
      catalog = async () => [entry("coded", 1, 1), entry("workers", 2, 2)];
      modelsDev = () =>
        Response.json(
          file({
            second: {
              coded: { input: 9, output: 9 },
              workers: { input: 9, output: 9 },
              both: { input: 9, output: 9 },
              last: { input: 4, output: 4 },
            },
            first: { both: { input: 3, output: 3, cache_read: 0.3, tiers: [{ input: 30, output: 30 }], reasoning: 7 } },
            other: { nobody: { input: 1, output: 1 } },
          }),
        );
      const models = {
        available: [{ id: "coded", price: usd(7, 7) }, { id: "workers" }, { id: "both" }, { id: "last" }, { id: "nobody" }],
      };
      const app = build({ models, modelPrices: { workersAI: { binding }, modelsDev: ["first", "second"], waitUntil } });
      const expected = { coded: usd(7, 7), workers: usd(2, 2), both: usd(3, 3, 0.3), last: usd(4, 4), nobody: undefined };
      expect(await refreshed(app)).toEqual(expected);
      expect(searches).not.toContain("coded");
      expect(downloads).toEqual(["https://models.dev/api.json"]);

      // A source the app no longer lists stops counting, though its prices are still stored.
      const fewer = build({ models, modelPrices: { modelsDev: ["second"], waitUntil } });
      expect(await pricesOf(fewer)).toMatchObject({ workers: usd(9, 9), both: usd(9, 9) });
      expect(await pricesOf(build({ models }))).toEqual({ ...expected, workers: undefined, both: undefined, last: undefined });
    });

    it("reads at once for a model added since, and leaves models.dev alone unless asked", async () => {
      await refreshed(build({ models: { available: [{ id: "alpha" }] }, modelPrices: { workersAI: { binding }, waitUntil } }));
      expect(await refreshed(build({ modelPrices: { workersAI: { binding }, waitUntil } }))).toEqual({ alpha: usd(1, 2), beta: usd(3, 4) });
      expect(downloads).toEqual([]);
    });

    it("keeps the last prices when a source fails, saves the others', tries again after an hour and logs no word of it", async () => {
      const app = build({ modelPrices: { workersAI: { binding }, modelsDev: ["shop"], waitUntil } });
      await refreshed(app);
      for (const [fail, kind] of [
        [() => new Response(SECRET, { status: 503, statusText: SECRET }), "http_503"],
        [() => new Response(null, { status: 302, headers: { location: "https://elsewhere.test/" } }), "http_302"],
        [() => new Response(`{ "${SECRET}`), "other"],
        [() => Promise.reject(new Error(SECRET)), "other"],
      ] as const) {
        modelsDev = fail;
        catalog = async () => [entry("alpha", 8, 9)];
        await makeDue();
        expect(await refreshed(app)).toEqual({ alpha: usd(8, 9), beta: usd(3, 4) });
        expect(await nextAfter()).toBe(1);
        expect(lines()).toContain(`Couldn't read model prices from models.dev: ${kind}. The last ones stay`);
        printed.mockClear();
      }
      modelsDev = () => Response.json(file({ shop: {} }));
      catalog = async (search) => (search === "alpha" ? [entry("alpha", 10, 11)] : Promise.reject(new Error(SECRET)));
      await makeDue();
      expect(await refreshed(app)).toEqual({ alpha: usd(10, 11), beta: usd(3, 4) });
      expect(await nextAfter()).toBe(1);
      expect(lines()).toContain("from workers-ai: other");
      expect(lines()).not.toContain(SECRET);
    });

    it("takes no price that isn't a sensible one", async () => {
      const odd: Record<string, unknown> = {
        free: { input: 0, output: 0 },
        half: { input: 0, output: 2 },
        text: { input: "1", output: 2 },
        minus: { input: -1, output: 2 },
        huge: { input: 1, output: 10_001 },
        cached: { input: 1, output: 2, cache_read: "0" },
        none: undefined,
        list: [1, 2],
      };
      // The last two are on every object without being in the file.
      const ids = [...Object.keys(odd), "constructor", "__proto__"];
      modelsDev = () => Response.json(file({ shop: odd }));
      const app = build({ models: { available: ids.map((id) => ({ id })) }, modelPrices: { modelsDev: ["shop", "typo"], waitUntil } });
      const prices = await refreshed(app);
      expect(Object.entries(prices).filter(([, price]) => price !== undefined)).toEqual([["half", usd(0, 2)]]);
      expect(lines()).toContain('models.dev has no provider "typo"');
      expect(await nextAfter()).toBe(24);

      catalog = async () => [entry("alpha", 0, 0), entry("beta", 1, 10_001)];
      expect(await refreshed(build({ modelPrices: { workersAI: { binding }, waitUntil } }))).toEqual({ alpha: undefined, beta: undefined });
    });

    it("answers and keeps its prices when a file is nested 100,000 levels deep, or cut off inside them", async () => {
      const app = build({ modelPrices: { workersAI: { binding }, modelsDev: ["shop"], waitUntil } });
      modelsDev = () => Response.json(file({ shop: { alpha: { input: 1, output: 2 } } }));
      expect(await refreshed(app)).toMatchObject({ alpha: usd(1, 2) });
      for (const [body, hours] of [
        ["[".repeat(100_000) + "]".repeat(100_000), 24],
        ['{"shop":{"models":{"alpha":{"cost":' + "[".repeat(100_000) + "]".repeat(100_000) + "}}}}", 24],
        ['{"a":'.repeat(100_000) + "1" + "}".repeat(100_000), 24],
        ["[".repeat(100_000), 1],
      ] as const) {
        modelsDev = () => new Response(body);
        await makeDue();
        expect(await refreshed(app)).toMatchObject({ alpha: usd(1, 2) });
        expect(await nextAfter()).toBe(hours);
      }
      expect(lines()).not.toMatch(/Unhandled|RangeError|Maximum call stack/);
    });

    it("stops a price file that is too large", async () => {
      let sent = 0;
      const chunk = new Uint8Array(1_000_000).fill(32);
      modelsDev = () => new Response(new ReadableStream({ pull: (c) => (sent++ < 60 ? c.enqueue(chunk) : c.close()) }));
      await refreshed(build({ modelPrices: { modelsDev: ["shop"], waitUntil } }));
      expect(lines()).toContain("from models.dev: other");
      expect(sent).toBeLessThan(25);
    });

    it("reads a long list of models five at a time", async () => {
      let [open, most] = [0, 0];
      catalog = async (search) => {
        most = Math.max(most, ++open);
        await new Promise((done) => setTimeout(done, 2));
        open -= 1;
        // A failure gives its place back too.
        if (search === "m3") throw new Error(SECRET);
        return [entry(search, 1, 2)];
      };
      const available = Array.from({ length: 30 }, (_, i) => ({ id: `m${i}` }));
      const prices = await refreshed(build({ models: { available }, modelPrices: { workersAI: { binding }, waitUntil } }));
      expect(Object.keys(prices).filter((id) => !prices[id])).toEqual(["m3"]);
      expect(searches).toHaveLength(30);
      expect(most).toBe(5);
    });

    it("reads nothing when every model has a price in the code", async () => {
      const models = { available: [{ id: "alpha", price: usd(1, 1) }] };
      await refreshed(build({ models, modelPrices: { workersAI: { binding }, modelsDev: ["shop"], waitUntil } }));
      expect([refreshes, searches, downloads]).toEqual([[], [], []]);
    });

    it("estimates a translation with the stored price of the model its request names, and reads prices after its answer", async () => {
      const app = build({
        modelPrices: { workersAI: { binding }, waitUntil },
        translator: (modelId) => ({
          modelId,
          async translate(_system, prompt, _signal, onResponse) {
            onResponse?.({ inputTokens: 100, outputTokens: 10 });
            return [...prompt.matchAll(/^@@([^@\n]+)@@$/gm)].map(([, id]) => `@@${id}@@\nVotre panier est vide.\n`).join("");
          },
        }),
      });
      async function post<T>(path: string, body: unknown, headers = {}): Promise<T> {
        const init = { ...POST, headers: { ...POST.headers, ...headers }, body: JSON.stringify(body) };
        const response = await app.fetch(new Request(`https://constellation.test${path}`, init));
        const answer = await response.json();
        expect(response.status, JSON.stringify(answer)).toBe(200);
        return answer as T;
      }
      const project = {
        id: "priced",
        name: "Bookshop",
        locales: ["fr-FR"],
        sourceLocale: "en-GB",
        useShared: { rules: true, dnt: true, terms: true },
        sources: [{ id: "default", name: "Default" }],
      };
      const { drafts } = await post<ConstellationState>("/api/drafts", { items: [{ after: { kind: "project", value: project } }] });
      await post("/api/publish", { refs: drafts.map((d) => d.ref), note: "first" });
      const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate"] }];
      const { key } = await post<{ key: { secret: string } }>("/api/service-accounts", { name: "Prices", grants, key: { name: "CI" } });
      const cost = async (model?: object): Promise<number | undefined> => {
        const body = { project: "priced", content: "Your basket is empty.", targetLocales: ["fr-FR"], model };
        const answer = await post<{ usage: { estimatedCostUsd?: number } }>("/api/v1/translate", body, {
          authorization: `Bearer ${key.secret}`,
        });
        return answer.usage.estimatedCostUsd;
      };

      expect(refreshes).toEqual([]);
      expect(await cost({ id: "beta" })).toBeUndefined();
      expect(refreshes).toHaveLength(1);
      await settle();
      expect(await cost({ id: "beta" })).toBeCloseTo(0.00034, 10);
      expect(await cost({ id: "beta", fallback: true })).toBeCloseTo(0.00034, 10);
      expect(await cost()).toBeCloseTo(0.00012, 10);
      expect(searches.sort()).toEqual(["alpha", "beta"]);
    });

    it("answers while a source hangs, and starts nothing for a caller it doesn't know", async () => {
      catalog = () => new Promise(() => {});
      const app = build({ modelPrices: { workersAI: { binding }, waitUntil } });
      user = null;
      expect((await app.fetch(new Request("https://constellation.test/api/state"))).status).toBe(401);
      await app.fetch(new Request("https://constellation.test/ready"));
      expect((await app.fetch(new Request("https://constellation.test/api/v1/translate", { ...POST, body: "{}" }))).status).toBe(401);
      expect(refreshes).toEqual([]);
      user = { email: ADMIN };
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
      expect(await nextAfter()).toBe(1);
    });

    it("answers whatever happens to stored prices, the refresh or waitUntil", async () => {
      const broken: SqlDatabase = {
        all: (sql, params) => (sql.includes("model_price") ? Promise.reject(new Error("no such table")) : db.all(sql, params)),
        batch: (statements) => db.batch(statements),
      };
      const app = build({
        db: broken,
        modelPrices: {
          workersAI: { binding },
          waitUntil: (work) => {
            refreshes.push(work);
            throw new Error("outside a request");
          },
        },
      });
      expect(await refreshed(app)).toEqual({ alpha: undefined, beta: undefined });
      expect(lines()).toContain("Couldn't read the stored model prices");
      expect(lines()).toContain("Couldn't refresh the model prices");
      expect(lines()).toContain("modelPrices.waitUntil failed");
    });

    it("stops the app at startup on an option that can't work", () => {
      const start = (modelPrices: unknown, extra = {}) => build({ modelPrices, ...extra } as Partial<ConstellationOptions>);
      expect(() => start({}, { models: undefined })).toThrow("modelPrices needs models");
      expect(() => start({ workersAI: { binding: undefined } })).toThrow("workersAI needs");
      expect(() => start({ workersAI: { accountId: "a", apiToken: " " } })).toThrow("workersAI needs");
      expect(() => start({ modelsDev: "anthropic" })).toThrow("modelsDev must list");
      expect(() => start({ modelsDev: [""] })).toThrow("modelsDev must list");
      expect(() => start({ waitUntil: true })).toThrow("waitUntil must be a function");
      expect(() => start({})).not.toThrow();
    });
  });
}
