import { jsonAdapter } from "@cloudflare/polystella-core/adapters";
import { createModelPriceLookup, formatUsageSummary, summarizeUsage, translateSegments } from "@cloudflare/polystella-core";
import { flattenCatalog } from "@cloudflare/polystella-core/catalog";
import { translateUiStringsForLocale } from "@cloudflare/polystella-core/catalog/translate";
import { createWorkersAIHttpTranslator } from "@cloudflare/polystella-core/providers/workers-ai";
import { describe, expect, it } from "vitest";

import {
  runCatalogWorkflow,
  runJsonWorkflow,
  runSegmentWorkflow,
  type Engine,
} from "../../packages/core/tests/fixtures/engine/workflow.js";
import {
  CATALOG_WITH_FALLBACK,
  CATALOG_WITHOUT_FALLBACK,
  JSON_WITH_SPLIT,
  SEGMENTS_WITHOUT_CHAIN,
  SEGMENTS_WITH_CHAIN,
} from "../../packages/core/tests/fixtures/engine/workflow-expected.js";

// The built package, without nodejs_compat: the same workflows and traces as packages/core/tests/engine-workflow.test.ts.
const engine: Engine = {
  translateSegments,
  translateUiStringsForLocale,
  flattenCatalog,
  jsonAdapter,
  createWorkersAIHttpTranslator,
  createModelPriceLookup,
  summarizeUsage,
  formatUsageSummary,
};

describe("the engine as one workflow in workerd", () => {
  it("resends only the key that failed validation, hands what is still unresolved to the fallback chain, and accounts for every call", async () => {
    expect(await runCatalogWorkflow(engine, { fallback: true, maxRetries: 2 })).toEqual(CATALOG_WITH_FALLBACK);
  });

  it("without a fallback chain, leaves the key that keeps failing empty after maxRetries + 1 calls and keeps the rest", async () => {
    expect(await runCatalogWorkflow(engine, { fallback: false, maxRetries: 2 })).toEqual(CATALOG_WITHOUT_FALLBACK);
  });

  it("translates nested JSON fields, splitting a reply cut off at the output token limit within the batch's calls", async () => {
    expect(await runJsonWorkflow(engine)).toEqual(JSON_WITH_SPLIT);
  });

  it("without a fallback chain or partial results, throws once maxRetries + 1 calls could not fix a segment", async () => {
    expect(await runSegmentWorkflow(engine, { chain: false })).toEqual(SEGMENTS_WITHOUT_CHAIN);
  });

  it("with a fallback chain and partial results, moves the unresolved segments to the fallback model and reports the one it could not fix", async () => {
    expect(await runSegmentWorkflow(engine, { chain: true })).toEqual(SEGMENTS_WITH_CHAIN);
  });
});
