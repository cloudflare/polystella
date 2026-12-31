// Web APIs only: tests/model-prices.test.ts runs this on the source with SQLite, and tests/workerd/model-prices.test.ts on the
// built package with D1. Every price source is made up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPrice } from "@cloudflare/polystella-core";
import type { Constellation, ConstellationOptions, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { previewing, readingEverything, type EverythingAnswer } from "../fixtures.js";
import { conforming } from "./conforming.js";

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
  const create = readingEverything(previewing(conforming(host.createConstellation)));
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
    /** While true, every read and write of stored prices fails, as it would on a database that lacks their tables. */
    let pricesDown: boolean;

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
      pricesDown = false;
      catalog = async () => [entry("alpha", 1, 2), entry("beta", 3, 4)];
      modelsDev = () => Response.json(file({}));
      printed = vi.spyOn(console, "error").mockImplementation(() => {});
      vi.stubGlobal("fetch", async (input: string) => {
        downloads.push(input);
        return modelsDev();
      });
      // D1 keeps its rows between tests.
      await build({}).fetch(new Request("https://constellation.test/api/everything"));
      await db.batch([{ sql: "DELETE FROM model_prices" }, { sql: "DELETE FROM model_price_refreshes" }]);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    const touchesPrices = ({ sql }: { sql: string }) => /^\s*(SELECT|INSERT|UPDATE|DELETE)[\s\S]*model_price/i.test(sql);
    const flaky: SqlDatabase = {
      all: (sql, params) =>
        pricesDown && touchesPrices({ sql }) ? Promise.reject(new Error("no such table: model_prices")) : db.all(sql, params),
      batch: (statements) =>
        pricesDown && statements.some(touchesPrices) ? Promise.reject(new Error("no such table: model_prices")) : db.batch(statements),
    };
    const build = (options: Partial<ConstellationOptions>): Constellation =>
      create({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => user,
        models: { available: [{ id: "alpha" }, { id: "beta" }] },
        log: () => {},
        waitUntil,
        ...options,
      });
    /** Makes the Workers AI catalog wait for `release()`; `started()` resolves once a read is waiting. */
    function holdCatalog(answer: () => unknown[]) {
      let release!: () => void;
      const held = new Promise<void>((done) => (release = done));
      catalog = async () => (await held, answer());
      return { release, started: () => vi.waitFor(() => expect(searches.length).toBeGreaterThan(0)) };
    }
    const settle = async (): Promise<void> => void (await Promise.all(refreshes));
    /** The prices the app answers with, before any refresh this read starts. */
    async function pricesOf(app: Constellation): Promise<Record<string, ModelPrice | undefined>> {
      const response = await app.fetch(new Request("https://constellation.test/api/everything"));
      expect(response.status).toBe(200);
      const { models } = (await response.json()) as EverythingAnswer;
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
    const send = (app: Constellation, path: string, body: unknown, headers = {}): Promise<Response> =>
      app.fetch(
        new Request(`https://constellation.test${path}`, {
          ...POST,
          headers: { ...POST.headers, ...headers },
          body: JSON.stringify(body),
        }),
      );
    const setPrice = (app: Constellation, model: string, price: unknown) => send(app, "/api/model-prices", { model, price });
    const refetch = (app: Constellation) => send(app, "/api/model-prices/refresh", {});
    async function stateOf(app: Constellation): Promise<EverythingAnswer> {
      return (await (await app.fetch(new Request("https://constellation.test/api/everything"))).json()) as EverythingAnswer;
    }
    /** Where each price comes from, in the models' order. */
    const originsOf = async (app: Constellation) => (await stateOf(app)).modelPrices.from.map((p) => `${p.model}: ${p.source}`);
    /** Makes the last refresh start `seconds` ago. */
    const startedAgo = (seconds: number) =>
      db.batch([{ sql: "UPDATE model_price_refreshes SET started_at = ?", params: [new Date(Date.now() - seconds * 1000).toISOString()] }]);

    it("reads each price once a day, after the answer, and every app on the database gets it", async () => {
      const app = build({ modelPrices: { workersAI: { binding } } });
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
      await settle();
      expect(await pricesOf(app)).toEqual({ alpha: usd(1, 2), beta: usd(3, 4) });
      expect(await refreshed(build({ modelPrices: { workersAI: { binding } } }))).toEqual({ alpha: usd(1, 2), beta: usd(3, 4) });
      expect(searches.sort()).toEqual(["alpha", "beta"]);
      expect(await nextAfter()).toBe(24);

      catalog = async () => [entry("alpha", 5, 6)];
      await makeDue();
      // A model the catalog no longer lists keeps its last price.
      expect(await refreshed(app)).toEqual({ alpha: usd(5, 6), beta: usd(3, 4) });
      expect(lines()).toBe("");
    });

    it("lets one of several requests that find a refresh due do it", async () => {
      const apps = [1, 2, 3].map(() => build({ modelPrices: { workersAI: { binding } } }));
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
      const app = build({ models, modelPrices: { workersAI: { binding }, modelsDev: ["first", "second"] } });
      const expected = { coded: usd(7, 7), workers: usd(2, 2), both: usd(3, 3, 0.3), last: usd(4, 4), nobody: undefined };
      expect(await refreshed(app)).toEqual(expected);
      expect(searches).not.toContain("coded");
      expect(downloads).toEqual(["https://models.dev/api.json"]);

      // A source the app no longer lists stops counting, though its prices are still stored.
      const fewer = build({ models, modelPrices: { modelsDev: ["second"] } });
      expect(await pricesOf(fewer)).toMatchObject({ workers: usd(9, 9), both: usd(9, 9) });
      expect(await pricesOf(build({ models }))).toEqual({ ...expected, workers: undefined, both: undefined, last: undefined });
    });

    it("reads at once for a model added since, and leaves models.dev alone unless asked", async () => {
      await refreshed(build({ models: { available: [{ id: "alpha" }] }, modelPrices: { workersAI: { binding } } }));
      expect(await refreshed(build({ modelPrices: { workersAI: { binding } } }))).toEqual({ alpha: usd(1, 2), beta: usd(3, 4) });
      expect(downloads).toEqual([]);
    });

    it("keeps the last prices when a source fails, saves the others', tries again after an hour and logs no word of it", async () => {
      const app = build({ modelPrices: { workersAI: { binding }, modelsDev: ["shop"] } });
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
      const app = build({ models: { available: ids.map((id) => ({ id })) }, modelPrices: { modelsDev: ["shop", "typo"] } });
      const prices = await refreshed(app);
      expect(Object.entries(prices).filter(([, price]) => price !== undefined)).toEqual([["half", usd(0, 2)]]);
      expect(lines()).toContain('models.dev has no provider "typo"');
      expect(await nextAfter()).toBe(24);

      catalog = async () => [entry("alpha", 0, 0), entry("beta", 1, 10_001)];
      expect(await refreshed(build({ modelPrices: { workersAI: { binding } } }))).toEqual({ alpha: undefined, beta: undefined });
    });

    it("answers and keeps its prices when a file is nested 100,000 levels deep, or cut off inside them", async () => {
      const app = build({ modelPrices: { workersAI: { binding }, modelsDev: ["shop"] } });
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
      await refreshed(build({ modelPrices: { modelsDev: ["shop"] } }));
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
      const prices = await refreshed(build({ models: { available }, modelPrices: { workersAI: { binding } } }));
      expect(Object.keys(prices).filter((id) => !prices[id])).toEqual(["m3"]);
      expect(searches).toHaveLength(30);
      expect(most).toBe(5);
    });

    it("reads nothing when every model has a price in the code", async () => {
      const models = { available: [{ id: "alpha", price: usd(1, 1) }] };
      await refreshed(build({ models, modelPrices: { workersAI: { binding }, modelsDev: ["shop"] } }));
      expect([refreshes, searches, downloads]).toEqual([[], [], []]);
    });

    it("estimates a translation with the stored price of the model its request names, and reads prices after its answer", async () => {
      const app = build({
        db: flaky,
        modelPrices: { workersAI: { binding } },
        translator: (modelId) => ({
          modelId,
          async translate(_system, prompt, _signal, onResponse) {
            onResponse?.({ inputTokens: 100, outputTokens: 10 });
            return [...prompt.matchAll(/^@@([^@\n]+)@@$/gm)].map(([, id]) => `@@${id}@@\nVotre panier est vide.\n`).join("");
          },
        }),
      });
      async function post<T>(path: string, body: unknown, headers = {}): Promise<T> {
        const response = await send(app, path, body, headers);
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
      const { drafts } = await post<EverythingAnswer>("/api/drafts", {
        items: [{ after: { kind: "project", value: project }, base: null }],
      });
      await post("/api/publish", { drafts, note: "first" });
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

      await post("/api/model-prices", { model: "beta", price: usd(10, 20) });
      expect(await cost({ id: "beta" })).toBeCloseTo(0.0012, 10);
      // Typed in, 0 means free. In a price list it means no price.
      await post("/api/model-prices", { model: "beta", price: usd(0, 0) });
      expect(await cost({ id: "beta" })).toBe(0);
      await post("/api/model-prices", { model: "beta", price: null });
      expect(await cost({ id: "beta" })).toBeCloseTo(0.00034, 10);

      // Without its stored prices the app still translates and answers its state, only with no estimate.
      pricesDown = true;
      expect(await cost({ id: "beta" })).toBeUndefined();
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
      expect(lines()).toContain("Couldn't read the stored model prices");
      expect((await setPrice(app, "beta", usd(1, 1))).status).toBe(500);
      pricesDown = false;
      expect(await cost({ id: "beta" })).toBeCloseTo(0.00034, 10);

      // A removal that couldn't happen says so.
      await setPrice(app, "beta", usd(5, 6));
      pricesDown = true;
      expect((await setPrice(app, "beta", null)).status).toBe(500);
      pricesDown = false;
      expect(await pricesOf(app)).toMatchObject({ beta: usd(5, 6) });
    });

    it("puts the price set on the screen first, and shows the next one once it is removed", async () => {
      const models = { available: [{ id: "coded", price: usd(7, 7) }, { id: "alpha", label: "Alpha" }, { id: "nobody" }] };
      const app = build({ models, modelPrices: { workersAI: { binding } } });
      await refreshed(app);
      const before = { coded: usd(7, 7), alpha: usd(1, 2), nobody: undefined };
      expect(await originsOf(app)).toEqual(["coded: code", "alpha: workers-ai"]);

      for (const model of ["coded", "alpha", "nobody"]) expect((await setPrice(app, model, usd(5, 6, 0.5))).status).toBe(200);
      expect(await pricesOf(app)).toEqual({ coded: usd(5, 6, 0.5), alpha: usd(5, 6, 0.5), nobody: usd(5, 6, 0.5) });
      const { modelPrices, events } = await stateOf(app);
      expect(modelPrices.from.map((p) => p.source)).toEqual(["screen", "screen", "screen"]);
      expect(Object.keys(modelPrices.from[0] ?? {}).sort()).toEqual(["model", "source", "updatedAt"]);
      expect(events.filter((e) => e.title.endsWith("set the price of Alpha"))[0]).toMatchObject({
        type: "models",
        detail: "$5 in, $0.5 cached in, $6 out per million tokens · was: $1 in, $2 out per million tokens",
      });

      // A refetch keeps what is under a set price fresh, and leaves the set price alone.
      catalog = async () => [entry("alpha", 8, 9)];
      await startedAgo(61);
      expect((await refetch(app)).status).toBe(200);
      expect(await pricesOf(app)).toMatchObject({ alpha: usd(5, 6, 0.5) });
      for (const model of ["coded", "alpha", "nobody"]) expect((await setPrice(app, model, null)).status).toBe(200);
      expect(await pricesOf(app)).toEqual({ ...before, alpha: usd(8, 9) });
      const count = (await stateOf(app)).events.length;
      expect((await setPrice(app, "alpha", null)).status).toBe(200);
      expect((await stateOf(app)).events).toHaveLength(count);
    });

    it("keeps the screen's choice when it changes while a refetch is reading", async () => {
      const models = { available: [{ id: "coded", price: usd(7, 7) }, { id: "alpha" }, { id: "beta" }] };
      const app = build({ models, modelPrices: { workersAI: { binding } } });
      await refreshed(app);
      /** Runs `during` once a refetch is waiting on the catalog, then lets it finish with `fetched`. */
      async function whileRefetching(fetched: unknown, during: () => Promise<unknown>): Promise<void> {
        const hold = holdCatalog(() => [fetched]);
        searches = [];
        await startedAgo(61);
        const reading = refetch(app);
        await hold.started();
        await during();
        hold.release();
        expect((await reading).status).toBe(200);
      }

      // Saved meanwhile: the price used is the saved one, and the fetched one is what shows once it is removed.
      await whileRefetching(entry("alpha", 8, 9), () =>
        Promise.all([setPrice(app, "alpha", usd(5, 6)), setPrice(app, "coded", usd(4, 4))]),
      );
      expect(await pricesOf(app)).toMatchObject({ alpha: usd(5, 6), coded: usd(4, 4) });
      expect(await originsOf(app)).toEqual(["coded: screen", "alpha: screen", "beta: workers-ai"]);
      await Promise.all([setPrice(app, "alpha", null), setPrice(app, "coded", null)]);
      expect(await pricesOf(app)).toMatchObject({ alpha: usd(8, 9), coded: usd(7, 7) });

      // Removed meanwhile: it stays removed, and the fetched or code price shows.
      await Promise.all([setPrice(app, "alpha", usd(5, 6)), setPrice(app, "coded", usd(4, 4))]);
      await whileRefetching(entry("alpha", 10, 11), () => Promise.all([setPrice(app, "alpha", null), setPrice(app, "coded", null)]));
      expect(await pricesOf(app)).toMatchObject({ alpha: usd(10, 11), coded: usd(7, 7) });
      expect(await originsOf(app)).toEqual(["coded: code", "alpha: workers-ai", "beta: workers-ai"]);
    });

    it("keeps the old prices when a refetch's caller leaves or it never finishes, and allows the next one after a minute", async () => {
      for (const [index, how] of (["aborted", "answer never read", "killed"] as const).entries()) {
        const app = build({ modelPrices: { workersAI: { binding } }, waitUntil: how === "killed" ? undefined : waitUntil });
        const before = await refreshed(app);
        const hold = holdCatalog(() => []);
        searches = [];
        await startedAgo(61);
        const caller = new AbortController();
        const request = new Request("https://constellation.test/api/model-prices/refresh", { ...POST, body: "{}", signal: caller.signal });
        const stuck = (how === "aborted" ? app.fetch(request) : refetch(app)).catch(() => undefined);
        await hold.started();
        if (how === "aborted") caller.abort();

        expect(await pricesOf(app)).toEqual(before);
        const early = await refetch(app);
        expect(early.status, how).toBe(429);
        expect(Number(early.headers.get("retry-after"))).toBeGreaterThan(0);
        expect(Number(early.headers.get("retry-after"))).toBeLessThanOrEqual(60);
        expect(searches).toHaveLength(2);

        catalog = async () => [entry("alpha", 20 + index, 21)];
        await startedAgo(61);
        expect(await (await refetch(app)).json(), how).toEqual({ failed: [] });
        expect(await pricesOf(app)).toEqual({ alpha: usd(20 + index, 21), beta: before.beta });
        // Tidy up: let the stuck one end.
        hold.release();
        await Promise.all([stuck, settle()]);
      }
    });

    it("keeps a screen price while its model is out of the code, and shows it again when the model returns", async () => {
      const sources = { modelPrices: { workersAI: { binding } } };
      const both = build(sources);
      await refreshed(both);
      expect((await setPrice(both, "beta", usd(5, 6))).status).toBe(200);

      const alphaOnly = build({ ...sources, models: { available: [{ id: "alpha" }] } });
      expect(await refreshed(alphaOnly)).toEqual({ alpha: usd(1, 2) });
      expect(await originsOf(alphaOnly)).toEqual(["alpha: workers-ai"]);
      await startedAgo(61);
      expect((await refetch(alphaOnly)).status).toBe(200);
      expect((await setPrice(alphaOnly, "beta", null)).status).toBe(400);

      expect(await pricesOf(build(sources))).toEqual({ alpha: usd(1, 2), beta: usd(5, 6) });
    });

    it("takes a price without any source to read, and then has nothing to refetch", async () => {
      const app = build({});
      expect((await stateOf(app)).modelPrices).toEqual({ from: [], refetchable: false });
      expect((await setPrice(app, "alpha", usd(5, 6))).status).toBe(200);
      expect(await pricesOf(app)).toEqual({ alpha: usd(5, 6), beta: undefined });
      expect((await refetch(app)).status).toBe(400);
      expect((await setPrice(build({ models: undefined }), "alpha", usd(5, 6))).status).toBe(400);
      expect([refreshes, searches, downloads]).toEqual([[], [], []]);
    });

    it("refetches at once, one at a time, and then pauses for a minute", async () => {
      const app = build({ modelPrices: { workersAI: { binding } } });
      expect((await stateOf(app)).modelPrices.refetchable).toBe(true);
      await settle();
      // The automatic refresh counts too.
      const early = await refetch(app);
      expect(early.status).toBe(429);
      expect(Number(early.headers.get("retry-after"))).toBeGreaterThan(50);
      expect(((await early.json()) as { error: string }).error).toMatch(/^Prices were just updated\. Try again in \d+ seconds\.$/);

      catalog = async () => [entry("alpha", 5, 6)];
      await startedAgo(61);
      searches = [];
      const answers = await Promise.all([refetch(app), refetch(build({ modelPrices: { workersAI: { binding } } }))]);
      expect(answers.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(searches.sort()).toEqual(["alpha", "beta"]);
      const [done] = answers.filter((r) => r.status === 200);
      expect(await done?.json()).toEqual({ failed: [] });
      expect(await pricesOf(app)).toEqual({ alpha: usd(5, 6), beta: usd(3, 4) });
      expect(await nextAfter()).toBe(24);

      await startedAgo(50);
      const later = await refetch(app);
      expect(Number(later.headers.get("retry-after"))).toBeLessThanOrEqual(10);
      expect(searches).toHaveLength(2);
    });

    it("keeps the last prices when a refetch fails, and names the sources without a word of theirs", async () => {
      const app = build({ modelPrices: { workersAI: { binding }, modelsDev: ["shop"] } });
      await refreshed(app);
      modelsDev = () => new Response(SECRET, { status: 503, statusText: SECRET });
      catalog = async () => [entry("alpha", 8, 9)];
      for (const [failed, price] of [
        [["models.dev"], usd(8, 9)],
        [["workers-ai", "models.dev"], usd(8, 9)],
      ] as const) {
        await startedAgo(61);
        const answer = await refetch(app);
        expect(answer.status).toBe(200);
        expect(((await answer.json()) as { failed: string[] }).failed.sort()).toEqual([...failed].sort());
        expect(await pricesOf(app)).toEqual({ alpha: price, beta: usd(3, 4) });
        expect(await nextAfter()).toBe(1);
        const [event] = (await stateOf(app)).events;
        expect(event?.title).toMatch(/ updated the model prices$/);
        for (const name of failed) expect(event?.detail).toContain(name);
        const again = (await (await refetch(app)).json()) as { error: string };
        expect(again.error).toMatch(/^Prices are being read, or a source just failed\./);
        expect(JSON.stringify([event, again]) + lines()).not.toContain(SECRET);
        catalog = () => Promise.reject(new Error(SECRET));
      }
    });

    it("hands a refetch to waitUntil, so it ends when its caller leaves, and reports a failed save once", async () => {
      const app = build({ modelPrices: { workersAI: { binding } } });
      await refetch(app);
      expect(refreshes).toHaveLength(1);
      const broken: SqlDatabase = {
        all: (sql, params) => db.all(sql, params),
        batch: (statements) =>
          statements.some((s) => s.sql.includes("INTO model_prices")) ? Promise.reject(new Error("disk full")) : db.batch(statements),
      };
      await startedAgo(61);
      expect((await refetch(build({ db: broken, modelPrices: { workersAI: { binding } } }))).status).toBe(500);
      // It would throw here if the copy given to waitUntil still rejected.
      await settle();
    });

    it("lets only publishers of Shared · all locales change prices, and only from the app itself", async () => {
      const app = build({ modelPrices: { workersAI: { binding } } });
      const grant = (email: string, locale: string) =>
        send(app, "/api/people", { email, name: email, grants: [{ project: "shared", source: "*", locale }] });
      expect((await grant("german@example.com", "de-DE")).status).toBe(200);
      expect((await grant("shared@example.com", "*")).status).toBe(200);
      const paths = ["/api/model-prices", "/api/model-prices/refresh"];
      const body = { model: "alpha", price: usd(5, 6) };
      for (const [email, status] of [
        [null, 401],
        ["german@example.com", 403],
      ] as const) {
        user = email === null ? null : { email };
        for (const path of paths) expect((await send(app, path, body)).status, `${email} ${path}`).toBe(status);
      }
      user = { email: ADMIN };
      // A form on another site can send these without asking the browser first.
      for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"])
        for (const path of paths) expect((await send(app, path, body, { "content-type": type })).status).toBe(415);
      expect([refreshes, searches]).toEqual([[], []]);
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
      await settle();
      await startedAgo(61);
      user = { email: "shared@example.com" };
      for (const path of paths) expect((await send(app, path, body)).status).toBe(200);
      expect(await pricesOf(app)).toMatchObject({ alpha: usd(5, 6) });
    });

    it("refuses a model it doesn't offer and a price that can't be one", async () => {
      const app = build({});
      for (const [model, price] of [
        ["gamma", usd(1, 2)],
        [undefined, usd(1, 2)],
        ["alpha", undefined],
        ["alpha", "1"],
        ["alpha", { inputPerMillion: 1 }],
        ["alpha", usd(-1, 2)],
        ["alpha", usd(1, 10_001)],
        ["alpha", usd(1, 2, 10_001)],
        ["alpha", { inputPerMillion: "1", outputPerMillion: 2 }],
        ["alpha", { ...usd(1, 2), note: SECRET }],
      ])
        expect((await send(app, "/api/model-prices", { model, price })).status, JSON.stringify([model, price])).toBe(400);
      expect(await pricesOf(app)).toEqual({ alpha: undefined, beta: undefined });
    });

    it("answers while a source hangs, and starts nothing for a caller it doesn't know", async () => {
      catalog = () => new Promise(() => {});
      const app = build({ modelPrices: { workersAI: { binding } } });
      user = null;
      expect((await app.fetch(new Request("https://constellation.test/api/everything"))).status).toBe(401);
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
        modelPrices: { workersAI: { binding } },
        waitUntil: (work) => {
          refreshes.push(work);
          throw new Error("outside a request");
        },
      });
      expect(await refreshed(app)).toEqual({ alpha: undefined, beta: undefined });
      expect(lines()).toContain("Couldn't read the stored model prices");
      expect(lines()).toContain("Couldn't refresh the model prices");
      expect(lines()).toContain("waitUntil failed");
    });

    it("stops the app at startup on an option that can't work", () => {
      const start = (modelPrices: unknown, extra = {}) => build({ modelPrices, ...extra } as Partial<ConstellationOptions>);
      expect(() => start({}, { models: undefined })).toThrow("modelPrices needs models");
      expect(() => start({ workersAI: { binding: undefined } })).toThrow("workersAI needs");
      expect(() => start({ workersAI: { accountId: "a", apiToken: " " } })).toThrow("workersAI needs");
      expect(() => start({ modelsDev: "anthropic" })).toThrow("modelsDev must list");
      expect(() => start({ modelsDev: [""] })).toThrow("modelsDev must list");
      expect(() => start({}, { waitUntil: true })).toThrow("waitUntil must be a function");
      expect(() => start({ waitUntil })).toThrow("move waitUntil out of modelPrices, to the option waitUntil of createConstellation");
      expect(() => start({})).not.toThrow();
    });
  });
}
