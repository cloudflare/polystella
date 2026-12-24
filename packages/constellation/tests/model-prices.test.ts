import { describe, expect, it, vi } from "vitest";

import { modelCatalog } from "../src/index.js";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { modelPrices } from "../src/server/prices.js";
import { migrate } from "../src/server/sql.js";
import { defineModelPricesScenario } from "./scenarios/model-prices.js";

// tests/workerd/model-prices.test.ts runs the same scenario on the built package with D1.
defineModelPricesScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

describe("a source that never answers", () => {
  it("is given up on, so the refresh ends and the other source's prices are saved", async () => {
    // Fake timers don't reach AbortSignal.timeout.
    const stop = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(stop.signal);
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => Response.json({ shop: { models: { alpha: { cost: { input: 1, output: 2 } } } } }));
    try {
      const db = sqlite();
      await migrate(db);
      let work: Promise<unknown> = Promise.resolve();
      const prices = modelPrices(db, modelCatalog({ available: [{ id: "alpha" }] }), {
        workersAI: { binding: { models: () => new Promise(() => {}) } },
        modelsDev: ["shop"],
        waitUntil: (refresh) => (work = refresh),
      });
      prices.refreshWhenDue();
      await vi.waitFor(() => expect(timeout).toHaveBeenCalledWith(20_000));
      // Long enough for the other source, which answers at once.
      await new Promise((done) => setTimeout(done, 50));
      stop.abort(new DOMException("late", "TimeoutError"));
      await work;
      expect(printed.mock.calls.flat().join("\n")).toContain("from workers-ai: timeout");
      expect((await prices.priced()).catalog.available).toEqual([{ id: "alpha", price: { inputPerMillion: 1, outputPerMillion: 2 } }]);
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
