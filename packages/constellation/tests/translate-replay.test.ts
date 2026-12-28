import { describe, expect, it, vi } from "vitest";

import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { type TranslationResult, withoutGlossary } from "../src/translation/outcomes.js";
import { conforming } from "./scenarios/conforming.js";
import { defineTranslateReplayScenario } from "./scenarios/translate-replay.js";
import { ORIGIN, translationApp } from "./translate-app.js";

// tests/workerd/translate-replay.test.ts runs the same scenario on the built package with D1 and R2.
defineTranslateReplayScenario(
  { createConstellation: conforming(createConstellation), storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) },
  "on Node",
);

describe("a result without its glossary details", () => {
  it("keeps only the fields it names, so a new one stays hidden", () => {
    const usage = { calls: 1, inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, reasoningTokens: 0, complete: true };
    const problem = { code: "GLOSSARY_MISMATCH", message: "Fixed words", segment: "1" };
    const locale = {
      status: "partial" as const,
      content: "Bonjour",
      modelsUsed: ["alpha"],
      usage,
      cache: { hits: 0, misses: 1, bypassed: 0 },
    };
    const seen = { status: "partial" as const, results: { "fr-FR": { ...locale, warnings: [problem], errors: [problem] } }, usage };
    const secret = { ...problem, details: ["Panier"], later: "Panier" };
    const full = { ...seen, later: "Panier", results: { "fr-FR": { ...locale, later: "Panier", warnings: [secret], errors: [secret] } } };
    expect(JSON.parse(JSON.stringify(withoutGlossary(full as TranslationResult)))).toEqual(seen);
  });
});

// A real limit on the size of the database, which only SQLite can set for itself. D1's is far larger than a test can fill.
describe("a database that is full of expired answers", () => {
  const GONE = Date.now() - 3_600_000;

  async function fullApp() {
    const db = sqlite();
    let paid = 0;
    const { app, request } = await translationApp(
      ["fr-FR"],
      () => ({ modelId: "alpha", translate: async () => (paid++, "@@1@@\nBonjour\n") }),
      { db },
    );
    const send = async (key: string | undefined) => {
      const { headers, ...init } = request({ content: "Hello", targetLocales: ["fr-FR"] });
      const withKey = { ...headers, ...(key === undefined ? {} : { "idempotency-key": key }) };
      const response = await app.fetch(new Request(`${ORIGIN}/api/v1/translate`, { ...init, headers: withKey }));
      return { status: response.status, body: (await response.json()) as { replayOf?: string; results?: unknown } };
    };
    const pageCount = async (pragma: string): Promise<number> => Number(Object.values((await db.all(`PRAGMA ${pragma}`))[0] ?? {})[0]);
    await db.all(`PRAGMA max_page_count = ${(await pageCount("page_count")) + 60}`);
    let planted = 0;
    // Large rows first, then ever smaller ones, so that no page has room left for anything.
    for (const size of [100_000, 5_000, 200, 1]) {
      for (;;) {
        const answer = "x".repeat(size);
        const row = [`old-${planted}`, answer, size, new Date(GONE - planted).toISOString()];
        try {
          await db.batch([{ sql: "INSERT INTO translation_replays VALUES (?, 'f', 'r', 'blog', 'default', ?, ?, ?)", params: row }]);
          planted++;
        } catch {
          break;
        }
      }
    }
    const expired = async (): Promise<number> =>
      Number((await db.all("SELECT COUNT(*) AS n FROM translation_replays WHERE id LIKE 'old-%'"))[0]?.n);
    return {
      db,
      send,
      planted,
      expired,
      paid: () => paid,
      isFull: async () => (await pageCount("page_count")) === (await pageCount("max_page_count")),
    };
  }

  it("still translates, and keeps answers again after a few requests", async () => {
    const lines = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { send, planted, expired, paid, isFull } = await fullApp();
      expect(await isFull()).toBe(true);
      expect(planted).toBeGreaterThan(20);

      expect((await send(undefined)).status).toBe(200);
      // A request that can't take its key stops before it asks the provider, so that nothing is paid for twice.
      let kept = -1;
      for (let i = 0; i < 4 && kept < 0; i++) {
        const before = paid();
        const { status } = await send(`k${i}`);
        expect([200, 500]).toContain(status);
        if (status === 500) expect(paid()).toBe(before);
        else if ((await send(`k${i}`)).body.replayOf !== undefined) kept = i;
      }
      expect(kept).toBeGreaterThanOrEqual(0);
      expect(await expired()).toBeLessThan(planted);
      expect(lines.mock.calls.flat().join("\n")).not.toContain("Bonjour");
    } finally {
      lines.mockRestore();
    }
  });
});
