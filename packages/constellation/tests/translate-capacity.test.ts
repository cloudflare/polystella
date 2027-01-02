import { expect, it } from "vitest";
import { sqlite } from "../src/node/index.js";
import { createConstellation, memorySnapshots } from "../src/server/index.js";
import type { ProviderCall } from "../src/translation/calls.js";
import { type LocaleTranslation, failure } from "../src/translation/outcomes.js";
import { startOnNode } from "./capacity-world.js";
import { conforming } from "./scenarios/conforming.js";
import { defineTranslateCapacityScenario } from "./scenarios/translate-capacity.js";

// tests/workerd/translate-capacity.test.ts runs the same scenario on the built package with D1, R2 and the Durable Object.
defineTranslateCapacityScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: sqlite(), snapshots: memorySnapshots() }),
    startCapacity: startOnNode,
  },
  "on Node",
);

it("never says that nothing was paid when a call was sent, whatever the texts say", () => {
  const errors = [{ code: "CAPACITY_UNAVAILABLE", message: "", segment: "1" }] satisfies LocaleTranslation["errors"];
  const locales = [{ errors } as LocaleTranslation];
  expect(failure(locales, []).code).toBe("CAPACITY_UNAVAILABLE");
  expect(failure(locales, [{} as ProviderCall]).code).toBe("TRANSLATION_FAILED");
});
