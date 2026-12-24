import { describe, expect, it } from "vitest";

import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import { type TranslationResult, withoutGlossary } from "../src/translation/outcomes.js";
import { conforming } from "./scenarios/conforming.js";
import { defineTranslateReplayScenario } from "./scenarios/translate-replay.js";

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
