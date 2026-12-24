import { describe, expect, it, vi } from "vitest";

import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import type { SqlDatabase } from "../src/server/index.js";
import { DEFAULT_TRANSLATION_LIMITS } from "../src/translation/limits.js";
import { type TranslationResult, withoutGlossary } from "../src/translation/outcomes.js";
import { defineTranslateReplayScenario } from "./scenarios/translate-replay.js";
import { ORIGIN, translationApp } from "./translate-app.js";

// tests/workerd/translate-replay.test.ts runs the same scenario on the built package with D1 and R2.
defineTranslateReplayScenario({ createConstellation, storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }) }, "on Node");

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

describe("saving an answer", () => {
  it("holds the caller up until the request's time limit, and no longer", async () => {
    const real = sqlite();
    let stuck = false;
    const db: SqlDatabase = {
      all: real.all,
      batch: (statements) => {
        if (!statements.some(({ sql }) => sql.startsWith("UPDATE translation_replays"))) return real.batch(statements);
        stuck = true;
        return new Promise(() => {});
      },
    };
    const { app, request } = await translationApp(["fr-FR"], () => ({ modelId: "alpha", translate: async () => "@@1@@\nBonjour\n" }), {
      db,
    });
    const { headers, ...init } = request({ content: "Hello", targetLocales: ["fr-FR"] });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      let status = 0;
      const sent = app.fetch(new Request(`${ORIGIN}/api/v1/translate`, { ...init, headers: { ...headers, "idempotency-key": "k" } }));
      const answered = sent.then((response) => (status = response.status));
      await vi.waitFor(() => expect(stuck).toBe(true));
      await vi.advanceTimersByTimeAsync(DEFAULT_TRANSLATION_LIMITS.timeMs - 1_000);
      expect(status).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      await answered;
      expect(status).toBe(200);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
