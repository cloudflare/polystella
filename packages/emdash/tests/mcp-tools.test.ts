import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";

import type {
  AgentTranslateEntryResponse,
  BatchJobResultsResponse,
  BatchJobsResponse,
  BatchJobView,
  CatalogExportResponse,
  CatalogViewResponse,
  CollectionPolicyResponse,
  TranslateEntryResponse,
} from "../src/contracts.js";
import { MCP_TOOLS } from "../src/mcp-tools.js";
import { outputs } from "../src/operations.js";
import { createPluginRoutes } from "../src/server/routes/routes.js";
import { dependencies, options } from "./route-fixtures.js";

const tools = Object.entries(MCP_TOOLS);

describe("MCP tools", () => {
  const routes = createPluginRoutes(options(), dependencies());

  it.each(tools)("%s calls a private route that accepts POST", (_name, tool) => {
    const target = routes[tool.route];
    expect(target).toBeDefined();
    expect(target?.public).not.toBe(true);
    expect(target?.permission).toEqual(expect.any(String));
    expect(target?.methods).toContain("POST");
  });

  it("names every tool with characters MCP clients accept", () => {
    for (const [name] of tools) expect(name).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it("marks only the destructive mutation tools as destructive", () => {
    const destructive = tools.filter(([, tool]) => "destructive" in tool && tool.destructive === true).map(([name]) => name);
    expect(destructive).toEqual(["batch_start_publish_or_update", "translate_entry"]);
  });

  it.each(tools)("%s takes an object with no extra keys", (_name, tool) => {
    expect(tool.input.def.type).toBe("object");
    expect(z.toJSONSchema(tool.input)).toMatchObject({ type: "object", additionalProperties: false });
  });

  it.each(tools)("%s does not expose temperature or timeouts, which jobs set but do not list", (_name, tool) => {
    const schemas = [z.toJSONSchema(tool.input), z.toJSONSchema(tool.output, { io: "output", unrepresentable: "any" })];
    expect(JSON.stringify(schemas)).not.toMatch(/temperature|timeoutMs|TimeoutMs/);
  });

  describe("narrowed inputs", () => {
    const start = { collection: "posts", locales: ["fr-FR"] };

    it("batch_start accepts the safe fields only", () => {
      expect(MCP_TOOLS.batch_start.input.safeParse({ ...start, entryIds: ["a"] }).success).toBe(true);
      for (const extra of [
        { publish: true },
        { updateExisting: false },
        { settings: { model: "model-a" } },
        { confirm: "x" },
        { other: 1 },
      ]) {
        expect(MCP_TOOLS.batch_start.input.safeParse({ ...start, ...extra }).success).toBe(false);
      }
    });

    it("batch_start_publish_or_update accepts publish, updateExisting and confirm but not settings", () => {
      const input = MCP_TOOLS.batch_start_publish_or_update.input;
      expect(input.safeParse({ ...start, publish: true, updateExisting: true, confirm: "abc" }).success).toBe(true);
      expect(input.safeParse({ ...start, confirm: "" }).success).toBe(false);
      expect(input.safeParse({ ...start, settings: {} }).success).toBe(false);
    });

    it("batch_retry takes a job id only", () => {
      const input = MCP_TOOLS.batch_retry.input;
      expect(input.safeParse({ jobId: "j" }).success).toBe(true);
      for (const extra of [{ redo: true }, { rows: [{ entryId: "a", locale: "fr-FR" }] }, { settings: null }]) {
        expect(input.safeParse({ jobId: "j", ...extra }).success).toBe(false);
      }
    });

    it("batch_check takes up to 50 entry ids", () => {
      const input = MCP_TOOLS.batch_check.input;
      const ids = (count: number) => Array.from({ length: count }, (_, index) => `e${index}`);
      expect(input.safeParse({ collection: "posts", entryIds: ids(50) }).success).toBe(true);
      expect(input.safeParse({ collection: "posts", entryIds: ids(51) }).success).toBe(false);
      expect(input.safeParse({ collection: "posts", entryIds: [] }).success).toBe(false);
      expect(input.safeParse({ collection: "posts", entryIds: ["a"], publish: true }).success).toBe(false);
    });

    it("catalog_status needs a locale and bounds its filters", () => {
      const input = MCP_TOOLS.catalog_status.input;
      expect(input.safeParse({ locale: "fr-FR", only: "untranslated", group: "nav", limit: 500, cursor: "nav.home" }).success).toBe(true);
      expect(input.safeParse({}).success).toBe(false);
      for (const extra of [{ only: "active" }, { limit: 0 }, { limit: 501 }, { limit: 1.5 }, { group: "" }, { cursor: "" }, { other: 1 }]) {
        expect(input.safeParse({ locale: "fr-FR", ...extra }).success).toBe(false);
      }
    });

    it("translate_text may leave the model out", () => {
      const input = MCP_TOOLS.translate_text.input;
      expect(input.safeParse({ text: "Hello", targetLocale: "fr-FR" }).success).toBe(true);
      expect(input.safeParse({ text: "Hello", targetLocale: "fr-FR", model: "" }).success).toBe(false);
    });

    it("translate_entry accepts check, createDraft, updateDraft with blocks, publish and confirm, and rejects settings", () => {
      const input = MCP_TOOLS.translate_entry.input;
      const base = { collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title", "body"] };
      expect(input.safeParse(base).success).toBe(true);
      expect(input.safeParse({ ...base, action: "updateDraft", blocks: { body: ["b1", "b2"] }, confirm: "0123456789abcdef" }).success).toBe(
        true,
      );
      expect(input.safeParse({ ...base, action: "check" }).success).toBe(true);
      expect(input.safeParse({ ...base, publish: true }).success).toBe(true);
      for (const extra of [
        { action: "publish" },
        { settings: { model: "model-a" } },
        { model: "model-a" },
        { fields: [] },
        { blocks: { body: [] } },
        { confirm: "" },
        { extra: 1 },
      ]) {
        expect(input.safeParse({ ...base, ...extra }).success).toBe(false);
      }
    });
  });
});

describe("output schemas match the contracts", () => {
  const usage = {
    calls: 1,
    inputTokens: 2,
    cachedInputTokens: 0,
    outputTokens: 3,
    reasoningTokens: 0,
    unreportedCalls: 0,
    estimatedCostUsd: 0.01,
  };
  const job: BatchJobView = {
    id: "job-1",
    collection: "posts",
    locales: ["fr-FR"],
    total: 2,
    settings: { model: "model-a", reasoning: null, maxTokens: 512, instructions: "Be brief." },
    retryOf: null,
    status: "running",
    createdAt: "2026-09-03T00:00:00.000Z",
    publish: false,
    updateExisting: false,
    listing: false,
    truncated: false,
    entryCount: "all",
    counts: { created: 1, updated: 0, skipped: 0, failed: 1 },
    usage,
  };
  const jobs: BatchJobsResponse = { queueEnabled: true, jobs: [job], localeTags: { "fr-fr": "fr-FR" } };
  const results: BatchJobResultsResponse = {
    results: [
      {
        entryId: "a",
        title: "Hello",
        sourceSlug: "hello",
        locale: "fr-FR",
        outcome: "created",
        message: null,
        translation: { id: "t", locale: "fr-FR", slug: null, published: false },
        usage,
      },
      { entryId: "b", title: "Bye", sourceSlug: null, locale: "fr-FR", outcome: "failed", message: "boom", translation: null },
    ],
    nextCursor: null,
  };
  const catalog: CatalogViewResponse = {
    defaultLocale: "en-US",
    locale: "fr-FR",
    locales: [{ locale: "fr-FR", filePath: "src/i18n/fr-FR.json", runtimeEnabled: true }],
    groups: [{ key: "nav", title: null }],
    entries: [{ key: "greeting", source: "Hello", deployed: "Bonjour", override: null, state: "active" }],
    messageSyntax: "icu",
    localeTags: {},
  };
  const batchCheck = { entries: [{ entryId: "a", problem: null, unlistedBlockTypes: ["hero"], notice: "Review 1 same-page link (#a)." }] };
  const catalogStatus = {
    defaultLocale: catalog.defaultLocale,
    locale: catalog.locale,
    messageSyntax: catalog.messageSyntax,
    groups: catalog.groups,
    entries: catalog.entries,
    counts: { keys: 1, untranslated: 0, overridden: 0, matching: 1 },
    nextCursor: null,
  };
  const catalogExport: CatalogExportResponse = { filePath: "src/i18n/fr-FR.json", filename: "fr-FR.json", json: "{}" };
  const policy: CollectionPolicyResponse = {
    enabled: true,
    sourceLocale: "en-US",
    targetLocales: [{ locale: "fr-FR", code: "fr-FR" }],
    fields: ["title"],
    subFields: { faq: ["question"] },
    translateSeoWhenPublished: false,
    localeTags: {},
  };
  const translateEntry: TranslateEntryResponse = {
    outcome: "updated",
    translation: { id: "t-1", locale: "fr", slug: "hello", published: false },
    fieldsWritten: ["title", "body"],
    unlistedBlockTypes: [],
    notice: null,
    warnings: [],
    usage,
  };
  const translateEntryCheck: TranslateEntryResponse = {
    outcome: "checked",
    target: { exists: true, id: "t-1", locale: "fr", status: "draft" },
    fits: true,
    partCount: 1,
    blocks: {
      body: [
        { key: "h1", type: "block", style: "h2", preview: "Overview", isNew: false },
        { key: "img-1", type: "image", preview: "", isNew: false },
      ],
    },
    unlistedBlockTypes: [],
    notice: null,
    warnings: [],
  };
  const agentConfirm: AgentTranslateEntryResponse = {
    outcome: "confirmation_required",
    summary: 'Update existing fr-FR draft "t-1".',
    confirm: "0123456789abcdef0123456789abcdef",
  };

  it("parse a typed fixture of each contract", () => {
    expect(outputs.batchJob.parse(job)).toEqual(job);
    expect(outputs.batchJobs.parse(jobs)).toEqual(jobs);
    expect(outputs.batchResults.parse(results)).toEqual(results);
    expect(outputs.catalog.parse(catalog)).toEqual(catalog);
    expect(outputs.batchCheck.parse(batchCheck)).toEqual(batchCheck);
    expect(outputs.catalogStatus.parse(catalogStatus)).toEqual(catalogStatus);
    expect(outputs.catalogExport.parse(catalogExport)).toEqual(catalogExport);
    expect(outputs.policy.parse(policy)).toEqual(policy);
    expect(outputs.translateEntry.parse(translateEntry)).toEqual(translateEntry);
    expect(outputs.translateEntry.parse(translateEntryCheck)).toEqual(translateEntryCheck);
    expect(MCP_TOOLS.translate_entry.output.parse(agentConfirm)).toEqual(agentConfirm);
  });

  it("reject a value that breaks the contract", () => {
    expect(outputs.batchJob.safeParse({ ...job, status: "paused" }).success).toBe(false);
    expect(outputs.batchResults.safeParse({ ...results, nextCursor: undefined }).success).toBe(false);
    const [first] = results.results;
    const withoutSlug = { ...first, sourceSlug: undefined };
    expect(outputs.batchResults.safeParse({ ...results, results: [withoutSlug] }).success).toBe(false);
    expect(outputs.catalogStatus.safeParse({ ...catalogStatus, counts: { keys: 1 } }).success).toBe(false);
    expect(outputs.batchCheck.safeParse({ entries: [{ entryId: "a" }] }).success).toBe(false);
    expect(outputs.translateEntry.safeParse({ outcome: "confirmation_required" }).success).toBe(false);
  });

  it("accept every value of the contract types", () => {
    expectTypeOf<BatchJobView>().toExtend<z.output<typeof outputs.batchJob>>();
    expectTypeOf<BatchJobsResponse>().toExtend<z.output<typeof outputs.batchJobs>>();
    expectTypeOf<BatchJobResultsResponse>().toExtend<z.output<typeof outputs.batchResults>>();
    expectTypeOf<CatalogViewResponse>().toExtend<z.output<typeof outputs.catalog>>();
    expectTypeOf<CatalogExportResponse>().toExtend<z.output<typeof outputs.catalogExport>>();
    expectTypeOf<CollectionPolicyResponse>().toExtend<z.output<typeof outputs.policy>>();
    expectTypeOf<TranslateEntryResponse>().toExtend<z.output<typeof outputs.translateEntry>>();
    expectTypeOf<AgentTranslateEntryResponse>().toExtend<z.output<typeof MCP_TOOLS.translate_entry.output>>();
  });
});
