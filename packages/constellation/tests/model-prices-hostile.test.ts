// Price sources that send what they shouldn't, as made-up data. Node and SQLite only: scenarios/model-prices.ts holds the
// ordinary cases.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ModelPrice } from "@cloudflare/polystella-core";
import { sqlite } from "../src/node/index.js";
import {
  type Constellation,
  type ConstellationState,
  type SqlDatabase,
  createConstellation,
  memorySnapshots,
} from "../src/server/index.js";

import { readingEverything } from "./fixtures.js";
const ADMIN = "inger@example.com";
const MARKER = "MARKER-from-the-source-4711";
const usd = (inputPerMillion: number, outputPerMillion: number): ModelPrice => ({ inputPerMillion, outputPerMillion });
const rates = (input: unknown, output: unknown, currency = "USD", units = ["per M input tokens", "per M output tokens"]) => [
  { unit: units[0], price: input, currency },
  { unit: units[1], price: output, currency },
];
const entry = (name: string, input: unknown, output: unknown) => ({
  name,
  properties: [{ property_id: "price", value: rates(input, output) }],
});
const cost = (input: number, output: number) => ({ cost: { input, output } });
const devFile = (models: unknown) => ({ shop: { id: "shop", models } });

describe("price sources that send what they shouldn't", () => {
  let db: SqlDatabase;
  let output: string[];
  let fetched: string[];
  let refreshes: Promise<unknown>[];
  let catalog: (search: string) => unknown;
  let modelsDev: () => Response | Promise<Response>;

  const binding = { models: async ({ search }: { search: string }) => catalog(search) };
  const waitUntil = (work: Promise<unknown>): void => void refreshes.push(work);
  const both = () => ({ workersAI: { binding }, modelsDev: ["shop"] });
  const build = (
    models = ["alpha", "beta", "gamma"],
    sources: Parameters<typeof createConstellation>[0]["modelPrices"] = both(),
  ): Constellation =>
    readingEverything(createConstellation)({
      db,
      snapshots: memorySnapshots(),
      admins: [ADMIN],
      identity: async () => ({ email: ADMIN }),
      models: { available: models.map((id) => ({ id })) },
      modelPrices: sources,
      waitUntil,
      log: () => {},
    });
  async function state(app: Constellation): Promise<{ prices: Record<string, ModelPrice | undefined>; text: string }> {
    const response = await app.fetch(new Request("https://constellation.test/api/state"));
    const text = await response.text();
    expect(response.status).toBe(200);
    const { models } = JSON.parse(text) as ConstellationState;
    return { prices: Object.fromEntries((models?.available ?? []).map((m) => [m.id, m.price])), text };
  }
  /** The prices once the refresh this read starts is over. */
  async function refreshed(app: Constellation) {
    await state(app);
    await Promise.all(refreshes.splice(0));
    return state(app);
  }
  const makeDue = () => db.batch([{ sql: "UPDATE model_price_refreshes SET next_at = '2020-01-01T00:00:00.000Z'" }]);
  const nextAfterHours = async (): Promise<number> => {
    const [row] = await db.all("SELECT started_at, next_at FROM model_price_refreshes");
    return Math.round((Date.parse(String(row?.next_at)) - Date.parse(String(row?.started_at))) / 3_600_000);
  };
  const printed = (): string => output.join("\n");

  beforeEach(() => {
    db = sqlite();
    [output, fetched, refreshes] = [[], [], []];
    catalog = () => [];
    modelsDev = () => Response.json(devFile({}));
    for (const level of ["error", "warn", "log", "info", "debug"] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void output.push(args.map(String).join(" ")));
    vi.stubGlobal("fetch", async (input: string) => {
      fetched.push(String(input));
      return modelsDev();
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  /**
   * alpha and gamma are priced by models.dev only, beta by Workers AI only, so one source's loss shows in one model. They
   * start at 1/2, 1/2 and 3/4; `gamma` is what the file now says about gamma, and `now` the file's body.
   */
  async function hostile(
    now: () => Response | Promise<Response>,
    { retry, gamma, alpha }: { retry: number; gamma?: ModelPrice; alpha?: ModelPrice },
  ) {
    modelsDev = () => Response.json(devFile({ alpha: cost(1, 2), gamma: cost(1, 2) }));
    catalog = (search) => (search === "beta" ? [entry("beta", 3, 4)] : []);
    const app = build();
    expect((await refreshed(app)).prices).toEqual({ alpha: usd(1, 2), beta: usd(3, 4), gamma: usd(1, 2) });
    output.length = 0;
    fetched.length = 0;
    catalog = (search) => (search === "beta" ? [entry("beta", 5, 6)] : []);
    modelsDev = now;
    await makeDue();
    const after = await refreshed(app);
    await new Promise((done) => setImmediate(done));
    // The file was fetched, and the other source's model still moved on.
    expect(fetched.filter((url) => url === "https://models.dev/api.json")).toHaveLength(1);
    expect(after.prices).toEqual({ alpha: alpha ?? usd(1, 2), beta: usd(5, 6), gamma: gamma ?? usd(1, 2) });
    expect(after.text + printed()).not.toContain(MARKER);
    expect(await nextAfterHours()).toBe(retry);
    return after.prices;
  }

  const deep = (open: string, close: string, n = 100_000) => open.repeat(n) + close.repeat(n);
  const truncated = JSON.stringify(devFile({ alpha: cost(9, 9), [MARKER]: cost(9, 9) })).slice(0, -12);

  it.each([
    ["cut off halfway", () => new Response(truncated)],
    ["empty", () => new Response("")],
    ["cut off inside 100,000 levels", () => new Response(deep("[", "]").slice(0, -1))],
    ["HTML", () => new Response(`<html>${MARKER}</html>`, { headers: { "content-type": "text/html" } })],
    // Not JSON, whatever the bytes decode to.
    ["bytes that are no text", () => new Response(Uint8Array.from([0x7b, 0x00, 0xff, 0xfe, 0x7d]))],
  ])("keeps every old price and tries again in an hour when models.dev sends a file that is %s", async (_name, send) => {
    await hostile(send, { retry: 1 });
  });

  it.each([
    ["a top-level list", () => [devFile({ alpha: cost(9, 9) })]],
    ["a top-level string", () => MARKER],
    ["a top-level number", () => 7],
    ["a top-level null", () => null],
    ["a provider that is a string", () => ({ shop: MARKER })],
    ["a provider without models", () => ({ shop: { id: MARKER } })],
    ["models as a list", () => devFile([{ id: "alpha", ...cost(9, 9), [MARKER]: 1 }])],
    ["models as a string", () => devFile(MARKER)],
  ])("keeps every old price when models.dev sends valid JSON with %s", async (_name, send) => {
    await hostile(() => Response.json(send()), { retry: 24 });
  });

  it.each([
    ["100,000 lists inside each other", () => new Response(deep("[", "]"))],
    ["100,000 objects inside each other", () => new Response(`${'{"a":'.repeat(100_000)}1${"}".repeat(100_000)}`)],
    // Deep inside the provider, where the code reads on: models is nested and so is a cost.
    ["100,000 levels inside a provider", () => new Response(`{"shop":{"models":{"alpha":{"cost":${deep("[", "]")}}}}}`)],
  ])("keeps every old price when models.dev sends valid JSON of %s", async (_name, send) => {
    await hostile(send, { retry: 24 });
  });

  it.each([
    ["a cost that is a string", { cost: MARKER }],
    ["a cost that is a number", { cost: 5 }],
    ["a cost that is a list", { cost: [1, 2, MARKER] }],
    ["a cost that is null", { cost: null }],
    ["no cost", { id: MARKER }],
    ["a model that is null", null],
    ["a model that is a string", MARKER],
    ["prices that are objects and lists", { cost: { input: { a: MARKER }, output: [MARKER] } }],
    ["prices that are text", { cost: { input: MARKER, output: "2" } }],
  ])("keeps that model's old price and still reads the next one when models.dev sends %s", async (_name, alpha) => {
    const prices = await hostile(() => Response.json(devFile({ alpha, gamma: cost(11, 12) })), { retry: 24, gamma: usd(11, 12) });
    expect(prices.alpha).toEqual(usd(1, 2));
  });

  it("reads a valid file with invalid bytes in a model's name, and every price in it", async () => {
    const bytes = new TextEncoder().encode(
      `{"shop":{"models":{"~":{"cost":{"input":1,"output":1}},"alpha":${JSON.stringify(cost(21, 22))},"gamma":${JSON.stringify(cost(11, 12))}}}}`,
    );
    bytes[bytes.indexOf(0x7e)] = 0xff;
    await hostile(() => new Response(bytes), { retry: 24, alpha: usd(21, 22), gamma: usd(11, 12) });
  });

  it("gives an own __proto__ or constructor entry of the file its price, and a name it doesn't list none", async () => {
    modelsDev = () =>
      new Response(`{"shop":{"models":{"__proto__":${JSON.stringify(cost(1, 2))},"constructor":${JSON.stringify(cost(3, 4))}}}}`);
    const app = build(["__proto__", "constructor", "toString", "hasOwnProperty"], { modelsDev: ["shop"] });
    const { prices } = await refreshed(app);
    // Own values only: `prices.toString` would find the one every object has.
    const own = (model: string): unknown => Object.getOwnPropertyDescriptor(prices, model)?.value;
    expect(["__proto__", "constructor", "toString", "hasOwnProperty"].map(own)).toEqual([usd(1, 2), usd(3, 4), undefined, undefined]);
    expect(Object.keys(prices)).toHaveLength(4);
  });

  const unusable: [string, unknown][] = [
    ["prices in another currency", [{ name: "alpha", properties: [{ property_id: "price", value: rates(1, 2, "EUR") }] }]],
    [
      "a price for other units",
      [{ name: "alpha", properties: [{ property_id: "price", value: rates(1, 2, "USD", ["per K input tokens", "per image"]) }] }],
    ],
    [
      "one price in another currency",
      [{ name: "alpha", properties: [{ property_id: "price", value: [rates(1, 2)[0], rates(1, 2, "EUR")[1]] }] }],
    ],
    ["a price value that is an object", [{ name: "alpha", properties: [{ property_id: "price", value: { unit: MARKER } }] }]],
    ["a price value that is a string", [{ name: "alpha", properties: [{ property_id: "price", value: MARKER }] }]],
    ["properties that are a string", [{ name: "alpha", properties: MARKER }]],
    ["prices as text", [entry("alpha", "1", MARKER)]],
    ["prices that are 0 and 0", [entry("alpha", 0, 0)]],
    [
      "only junk",
      [
        null,
        undefined,
        5,
        MARKER,
        [],
        { name: null },
        { name: "alpha", properties: [null, { property_id: "price", value: [null, 3, MARKER] }] },
      ],
    ],
    ["the same model twice, the first without a price", [{ name: "alpha" }, entry("alpha", 1, 2)]],
  ];
  it.each(unusable)("keeps the old price, and reads the next model, when Workers AI sends %s", async (_name, sent) => {
    const app = build(["alpha", "beta"], { workersAI: { binding } });
    catalog = (search) => (search === "beta" ? [entry("beta", 3, 4)] : [entry("alpha", 7, 8)]);
    expect((await refreshed(app)).prices).toEqual({ alpha: usd(7, 8), beta: usd(3, 4) });
    catalog = (search) => (search === "beta" ? [entry("beta", 5, 6)] : sent);
    await makeDue();
    const { prices, text } = await refreshed(app);
    expect(prices).toEqual({ alpha: usd(7, 8), beta: usd(5, 6) });
    expect(text + printed()).not.toContain(MARKER);
    expect(await nextAfterHours()).toBe(24);
  });

  it("takes the good entry among junk in a Workers AI list", async () => {
    const app = build(["alpha"], { workersAI: { binding } });
    catalog = () => [null, 5, MARKER, { name: null }, { name: "beta", properties: [null] }, entry("alpha", 9, 10), entry("alpha", 1, 1)];
    expect((await refreshed(app)).prices).toEqual({ alpha: usd(9, 10) });
  });

  it.each([
    ["an object", () => ({ result: [entry("alpha", 1, 2)] })],
    ["a string", () => MARKER],
    ["null", () => null],
    ["nothing", () => undefined],
    ["a failure with its own words", () => Promise.reject(new Error(MARKER))],
    ["a failure that isn't an Error", () => Promise.reject(MARKER)],
    [
      "an entry with a field that throws",
      () => [
        {
          get name(): string {
            throw new Error(MARKER);
          },
        },
      ],
    ],
    [
      "a failure that throws at once",
      () => {
        throw new Error(MARKER);
      },
    ],
  ])("tries again in an hour, saves the other model's price and shows nothing when Workers AI answers %s", async (_name, send) => {
    const app = build(["alpha", "beta"], { workersAI: { binding } });
    catalog = (search) => (search === "beta" ? [entry("beta", 3, 4)] : [entry("alpha", 7, 8)]);
    await refreshed(app);
    catalog = (search) => (search === "beta" ? [entry("beta", 5, 6)] : (send() as never));
    await makeDue();
    const { prices, text } = await refreshed(app);
    expect(prices).toEqual({ alpha: usd(7, 8), beta: usd(5, 6) });
    expect(text + printed()).not.toContain(MARKER);
    expect(printed()).toContain("from workers-ai: other");
    expect(await nextAfterHours()).toBe(1);
  });

  it("keeps the token of the REST catalog out of the log when its answer is not what it should be", async () => {
    const token = "REST-TOKEN-0000";
    const fail = [
      () => new Response(`not json ${MARKER} ${token}`),
      () => Response.json({ result: MARKER }),
      () => Response.json(null),
      () => new Response(token, { status: 500, statusText: token }),
      () => Promise.reject(new TypeError(`${token} ${MARKER}`, { cause: new Error(token) })),
    ];
    for (const send of fail) {
      modelsDev = send;
      await refreshed(build(["alpha"], { workersAI: { accountId: "acct", apiToken: token } }));
      await db.batch([{ sql: "DELETE FROM model_price_refreshes" }]);
    }
    expect(fetched).toHaveLength(fail.length);
    expect(fetched.every((url) => url.includes("/accounts/acct/ai/models/search?search=alpha"))).toBe(true);
    expect(printed().match(/from workers-ai: (other|http_500)/g)).toHaveLength(fail.length);
    expect(printed()).not.toContain(token);
    expect(printed()).not.toContain(MARKER);
  });

  describe("a long list of models", () => {
    /** Counts the searches, and how many are open at once. */
    function counting(failWhen: (model: string) => boolean = () => false) {
      const seen = { calls: 0, open: 0, peak: 0 };
      catalog = async (search: string) => {
        seen.calls++;
        seen.peak = Math.max(seen.peak, ++seen.open);
        await new Promise((done) => setTimeout(done, 5));
        seen.open--;
        if (failWhen(search)) throw new Error(MARKER);
        return [entry(search, 1, 2)];
      };
      return seen;
    }
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `model-${i}`);
    const workersAI = () => ({ workersAI: { binding } });
    let warnings: Error[];
    const onWarning = (warning: Error): void => void warnings.push(warning);
    beforeEach(() => {
      warnings = [];
      process.on("warning", onWarning);
    });
    afterEach(() => void process.off("warning", onWarning));

    it.each([
      [1, 1],
      [20, 5],
      [100, 5],
    ])("with %i models makes one search each, at most 5 at once (%i), saves all and warns of nothing", async (n, peak) => {
      const seen = counting();
      const app = build(ids(n), workersAI());
      await state(app);
      expect(refreshes).toHaveLength(1);
      await Promise.all(refreshes.splice(0));
      // Warnings are emitted on the next tick.
      await new Promise((done) => setImmediate(done));
      expect([seen.calls, seen.peak]).toEqual([n, peak]);
      expect(Object.values((await state(app)).prices).filter((p) => p !== undefined)).toHaveLength(n);
      expect(await nextAfterHours()).toBe(24);
      expect(printed()).toBe("");
      expect(warnings.map(String)).toEqual([]);
    });

    it("with 100 models of which every third fails, saves the rest, logs once and tries again in an hour", async () => {
      const failing = new Set(ids(100).filter((_, i) => i % 3 === 0));
      const seen = counting((model) => failing.has(model));
      const { prices } = await refreshed(build(ids(100), workersAI()));
      expect([seen.calls, seen.peak]).toEqual([100, 5]);
      expect(Object.keys(prices).filter((model) => prices[model] === undefined)).toEqual([...failing]);
      expect(output.filter((line) => line.includes("Couldn't read model prices"))).toHaveLength(1);
      expect(printed()).not.toContain(MARKER);
      expect(await nextAfterHours()).toBe(1);
    });

    it("with 100 models that never answer, ends at the time limit, saves nothing and gives up the places in line", async () => {
      const stop = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockReturnValue(stop.signal);
      let calls = 0;
      catalog = () => (calls++, new Promise(() => {}));
      const app = build(ids(100), workersAI());
      await state(app);
      await vi.waitFor(() => expect(calls).toBe(5));
      stop.abort(new DOMException("late", "TimeoutError"));
      await Promise.all(refreshes.splice(0));
      await new Promise((done) => setImmediate(done));
      // The five that hang hold their places, so no sixth search starts, and the waiting ones leave the line.
      expect(calls).toBe(5);
      expect(printed()).toContain("from workers-ai: timeout");
      expect(Object.values((await state(app)).prices).filter((p) => p !== undefined)).toEqual([]);
      expect(await nextAfterHours()).toBe(1);
      expect(warnings.map(String)).toEqual([]);
    });
  });
});
