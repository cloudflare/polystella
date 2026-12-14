import type { RouteContext } from "emdash";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

import { catalogOverrideId } from "../src/catalog.js";
import type { BatchJobView, TranslationSandboxResponse } from "../src/contracts.js";
import { outputs } from "../src/operations.js";
import { createPluginRoutes } from "../src/server/routes/routes.js";
import { context, createKv, createStorage, dependencies, options, route } from "./route-fixtures.js";

interface StartOutcome {
  started: boolean;
  job?: BatchJobView;
  summary?: string;
  confirm?: string;
}

function setup(aiRun: (model: string, input: unknown) => Promise<unknown> = async () => ({ response: "@@sandbox:0@@\nBonjour" })) {
  const sent: unknown[] = [];
  const queue = { sendBatch: async (messages: Array<{ body: unknown }>) => sent.push(...messages.map(({ body }) => body)) };
  const routes = createPluginRoutes(options(), dependencies({ BATCH_QUEUE: queue, AI: { run: aiRun } }));
  const kv = createKv();
  const batch = { jobs: createStorage(), results: createStorage() };
  const call = (name: string, input: unknown, userId = "user-1"): Promise<unknown> => {
    const routeContext: RouteContext = context(input, kv, batch, userId);
    return route(routes, name).handler(routeContext);
  };
  const allow = (switches: { agentsMayPublish?: boolean; agentsMayUpdateExisting?: boolean }) => kv.set("settings:translation", switches);
  const start = async (input: unknown, userId?: string) => (await call("agent/batch-start", input, userId)) as StartOutcome;
  return { sent, kv, batch, call, allow, start };
}

const safe = { collection: "posts", locales: ["fr-FR"], entryIds: ["a", "b"] };

describe("agent/batch-start", () => {
  async function enabled() {
    const harness = setup();
    await harness.kv.set("settings:collectionPolicies", { posts: { fields: ["title"] }, pages: { fields: ["title"] } });
    return harness;
  }

  it("starts a safe job at once, as drafts that skip existing translations", async () => {
    const { start, batch, sent } = await enabled();
    const result = await start(safe);
    expect(result.started).toBe(true);
    expect(result.job).toMatchObject({ collection: "posts", locales: ["fr-FR"], publish: false, updateExisting: false, total: 2 });
    expect(await batch.jobs.count()).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("stores the delegated job on the batch routes' storage, as the caller's, and lists it", async () => {
    const { start, call, batch } = await enabled();
    const result = await start(safe, "user-7");
    const listed = (await call("batch/jobs", {})) as { jobs: BatchJobView[] };
    expect(listed.jobs.map(({ id }) => id)).toEqual([result.job?.id]);
    expect(await batch.jobs.get(result.job?.id ?? "")).toMatchObject({ createdBy: "user-7", collection: "posts", status: "running" });
  });

  it("drops keys other than the five it forwards, such as job settings", async () => {
    const { start } = await enabled();
    const result = await start({ ...safe, settings: { model: "model-a", maxTokens: 512 }, confirm: "x", extra: 1 });
    expect(result.started).toBe(true);
    expect(result.job?.settings).toBeNull();
  });

  it("ignores confirm and settings when neither publish nor updateExisting is set, and sends no model with the job", async () => {
    const { start, batch, sent } = await enabled();
    const result = await start({ ...safe, publish: false, updateExisting: false, confirm: "anything", settings: { model: "model-a" } });
    expect(result).toMatchObject({ started: true, job: { publish: false, updateExisting: false, settings: null } });
    expect(await batch.jobs.get(result.job?.id ?? "")).toMatchObject({ settings: null });
    expect(sent).toHaveLength(2);
    expect(sent).toEqual(expect.arrayContaining([expect.not.objectContaining({ settings: expect.anything() })]));
  });

  it("refuses to publish or replace unless an administrator allowed it", async () => {
    const { start, allow, batch } = await enabled();
    await expect(start({ ...safe, publish: true })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("administrator"),
    });
    await expect(start({ ...safe, updateExisting: true })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("administrator"),
    });

    await allow({ agentsMayPublish: true });
    await expect(start({ ...safe, updateExisting: true })).rejects.toMatchObject({ status: 403 });
    await allow({ agentsMayUpdateExisting: true });
    await expect(start({ ...safe, publish: true })).rejects.toMatchObject({ status: 403 });
    expect(await batch.jobs.count()).toBe(0);
  });

  it("returns a plan and starts nothing until the call is repeated with its confirm value", async () => {
    const { start, allow, batch, sent } = await enabled();
    await allow({ agentsMayPublish: true, agentsMayUpdateExisting: true });

    const publishPlan = await start({ ...safe, publish: true });
    expect(publishPlan).toMatchObject({
      started: false,
      summary: expect.stringContaining("published"),
      confirm: expect.stringMatching(/^[0-9a-f]{32}$/),
    });
    expect(publishPlan.job).toBeUndefined();
    const updatePlan = await start({ ...safe, updateExisting: true });
    expect(updatePlan.summary).toContain("replaced");
    expect(updatePlan.summary).not.toContain("published");
    expect(updatePlan.summary).toContain('2 selected entries of "posts"');
    expect((await start({ ...safe, entryIds: ["a", "a"], publish: true })).summary).toContain('1 selected entry of "posts"');
    expect(await batch.jobs.count()).toBe(0);
    expect(sent).toEqual([]);

    const started = await start({ ...safe, publish: true, confirm: publishPlan.confirm });
    expect(started).toMatchObject({ started: true, job: { publish: true, updateExisting: false } });
    const both = await start({ ...safe, publish: true, updateExisting: true });
    const bothStarted = await start({ ...safe, publish: true, updateExisting: true, confirm: both.confirm });
    expect(bothStarted.job).toMatchObject({ publish: true, updateExisting: true });
    expect(sent).toHaveLength(4);
  });

  it("does not accept a confirm value from different arguments or another user", async () => {
    const { start, allow, batch } = await enabled();
    await allow({ agentsMayPublish: true, agentsMayUpdateExisting: true });
    const plan = await start({ ...safe, publish: true });
    const attempts: Array<[unknown, string?]> = [
      [{ ...safe, locales: ["fr-FR", "de-DE"], publish: true }],
      [{ ...safe, collection: "pages", publish: true }],
      [{ ...safe, entryIds: ["a"], publish: true }],
      [{ collection: "posts", locales: ["fr-FR"], publish: true }],
      [{ ...safe, publish: true, updateExisting: true }],
      [{ ...safe, publish: true }, "user-2"],
    ];
    for (const [input, userId] of attempts) {
      const outcome = await start(Object.assign({}, input, { confirm: plan.confirm }), userId);
      expect(outcome.started).toBe(false);
      expect(outcome.confirm).not.toBe(plan.confirm);
    }
    await expect(start({ ...safe, publish: true, confirm: "nope" })).resolves.toMatchObject({ started: false });
    expect(await batch.jobs.count()).toBe(0);
  });

  it("refuses to plan a publish or replace for a collection that is not enabled, so no confirm value is issued", async () => {
    const { start, allow, batch } = await enabled();
    await allow({ agentsMayPublish: true });
    await expect(start({ ...safe, collection: "notes", publish: true })).rejects.toMatchObject({
      status: 403,
      message: expect.stringContaining("not enabled for this collection"),
    });
    expect(await batch.jobs.count()).toBe(0);
  });

  it("gives the same confirm value whatever the order or duplicates of locales and entry ids", async () => {
    const { start, allow } = await enabled();
    await allow({ agentsMayPublish: true });
    const base = { collection: "posts", publish: true };
    const one = await start({ ...base, locales: ["fr-FR", "de-DE"], entryIds: ["a", "b"] });
    const two = await start({ ...base, locales: ["de-DE", "fr-FR", "fr-FR"], entryIds: ["b", "a", "b"] });
    expect(two.confirm).toBe(one.confirm);
    const started = await start({ ...base, locales: ["de-DE", "fr-FR", "fr-FR"], entryIds: ["b", "a", "b"], confirm: one.confirm });
    expect(started.started).toBe(true);
    // A whole-collection call is a different plan from a selected-entries one.
    const whole = await start({ ...base, locales: ["fr-FR", "de-DE"] });
    expect(whole.confirm).not.toBe(one.confirm);
  });
});

describe("agent/batch-retry", () => {
  // A cancelled job has rows that never ran, so it can be retried.
  async function cancelledJob(flags: { publish?: boolean; updateExisting?: boolean }) {
    const harness = setup();
    await harness.kv.set("settings:collectionPolicies", { posts: { fields: ["title"] } });
    const job = (await harness.call("batch/start", { ...safe, ...flags })) as BatchJobView;
    await harness.call("batch/cancel", { jobId: job.id });
    return { ...harness, job };
  }

  it("delegates a job without publish or update flags, forwarding only the job id", async () => {
    const { call, job, sent } = await cancelledJob({});
    sent.length = 0;
    const retry = (await call("agent/batch-retry", {
      jobId: job.id,
      redo: true,
      rows: [{ entryId: "a", locale: "fr-FR" }],
      settings: { model: "model-a" },
    })) as BatchJobView;
    expect(retry).toMatchObject({ retryOf: job.id, total: 2, settings: null, status: "running" });
    expect(sent).toHaveLength(2);
  });

  it("redoes a failed row's earlier redo, and ignores rows, redo and settings in the agent input", async () => {
    const { call, job, sent } = await cancelledJob({});
    const row = (entryId: string, extra: Record<string, unknown>) => ({ jobId: job.id, entryId, locale: "fr-FR", ...extra });
    await call("batch/record", row("a", { outcome: "failed", message: "boom", redo: "a-fr" }));
    await call(
      "batch/record",
      row("b", { outcome: "created", message: null, translation: { id: "b-fr", locale: "fr-FR", slug: "b", published: false } }),
    );
    sent.length = 0;

    // Forwarded `rows` would pick only b and `redo` would redo it: neither reaches batch/retry.
    const retry = (await call("agent/batch-retry", {
      jobId: job.id,
      redo: true,
      rows: [{ entryId: "b", locale: "fr-FR" }],
      settings: { model: "model-a" },
    })) as BatchJobView;
    expect(sent).toEqual([{ jobId: retry.id, entryId: "a", locale: "fr-FR", redo: "a-fr" }]);
    expect(retry).toMatchObject({ retryOf: job.id, total: 1, settings: null });
  });

  it("refuses a job that publishes or replaces while the matching switch is off, and delegates once it is on", async () => {
    for (const flag of ["publish", "updateExisting"] as const) {
      const switchName = flag === "publish" ? "agentsMayPublish" : "agentsMayUpdateExisting";
      const { call, job, allow, sent } = await cancelledJob({ [flag]: true });
      sent.length = 0;
      await expect(call("agent/batch-retry", { jobId: job.id })).rejects.toMatchObject({
        status: 403,
        message: expect.stringContaining("administrator"),
      });
      expect(sent).toEqual([]);
      await allow({ [switchName]: true });
      await expect(call("agent/batch-retry", { jobId: job.id })).resolves.toMatchObject({ retryOf: job.id, [flag]: true });
    }
  });

  it("stores the retry as the caller's job, keeping the original's collection, locales and both flags", async () => {
    const { call, job, allow, batch } = await cancelledJob({ publish: true, updateExisting: true });
    await allow({ agentsMayPublish: true, agentsMayUpdateExisting: true });

    const retry = (await call("agent/batch-retry", { jobId: job.id }, "user-2")) as BatchJobView;

    expect(await batch.jobs.get(retry.id)).toMatchObject({
      createdBy: "user-2",
      retryOf: job.id,
      collection: "posts",
      locales: ["fr-FR"],
      publish: true,
      updateExisting: true,
    });
  });

  it("answers 404 for an unknown job", async () => {
    const { call } = setup();
    await expect(call("agent/batch-retry", { jobId: "missing" })).rejects.toMatchObject({ status: 404 });
  });
});

describe("agent/translate-text", () => {
  async function translate(input: Record<string, unknown>) {
    const models: string[] = [];
    const { call, kv } = setup(async (model) => {
      models.push(model);
      return { response: "@@sandbox:0@@\nBonjour" };
    });
    const result = (await call("agent/translate-text", input)) as TranslationSandboxResponse;
    return { models, result, kv };
  }

  it("uses the model Translation settings choose for the locale when none is given", async () => {
    const { models, result } = await translate({ text: "Hello", targetLocale: "fr-FR" });
    expect(result.translation).toBe("Bonjour");
    expect(models).toEqual(["model-b"]);
    expect((await translate({ text: "Hello", targetLocale: "de-DE" })).models).toEqual(["model-a"]);
  });

  it("uses the model it is given", async () => {
    expect((await translate({ text: "Hello", targetLocale: "fr-FR", model: "model-a" })).models).toEqual(["model-a"]);
  });

  it("forwards only text, targetLocale, model and instructions, so stray keys change nothing", async () => {
    const requests: unknown[] = [];
    const { call, kv } = setup(async (_model, input) => {
      requests.push(input);
      return { response: "@@sandbox:0@@\nBonjour" };
    });
    await kv.set("settings:translation", { debugEnabled: true });
    const input = { text: "Hello", targetLocale: "fr-FR", instructions: "Be formal" };
    const plain = (await call("agent/translate-text", input)) as TranslationSandboxResponse;
    const stray = (await call("agent/translate-text", {
      ...input,
      debug: true,
      settings: { model: "model-a", maxTokens: 1, debugEnabled: false },
      glossary: [{ source: "Hello", target: "Salut" }],
      extra: 1,
    })) as TranslationSandboxResponse;
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(requests[0]);
    expect(stray).toEqual(plain);
  });

  it("leaves out the debug trace even when debug mode is on", async () => {
    const { call, kv } = setup();
    await kv.set("settings:translation", { debugEnabled: true });
    const viaSandbox = (await call("translation-sandbox", {
      text: "Hello",
      targetLocale: "fr-FR",
      model: "model-a",
    })) as TranslationSandboxResponse;
    expect(viaSandbox.debug).toBeDefined();
    const viaAgent = (await call("agent/translate-text", { text: "Hello", targetLocale: "fr-FR" })) as TranslationSandboxResponse;
    expect(viaAgent).toMatchObject({ translation: "Bonjour" });
    expect(viaAgent).not.toHaveProperty("debug");
  });
});

describe("agent/catalog-status", () => {
  const configured = options();
  configured.catalogs.locales["en-US"] = {
    dictionary: { nav: { home: "Home", about: "About", blank: "" }, footer: { legal: "Legal" } },
    filePath: "src/i18n/en-US.json",
  };
  configured.catalogs.locales["fr-FR"] = { dictionary: { nav: { home: "Accueil", blank: "" } }, filePath: "src/i18n/fr-FR.json" };
  const routes = createPluginRoutes(configured, dependencies());
  const overrides = createStorage();
  const status = (input: unknown) => {
    const routeContext = context(input, createKv(), { jobs: createStorage(), results: createStorage() });
    routeContext.storage.catalog_overrides = overrides;
    return route(routes, "agent/catalog-status").handler(routeContext) as Promise<z.output<typeof outputs.catalogStatus>>;
  };
  const keys = (page: { entries: Array<{ key: string }> }) => page.entries.map(({ key }) => key);

  it("counts untranslated and overridden keys, filters them, and leaves out localeTags", async () => {
    const override = { locale: "fr-FR", key: "nav.about", value: "À propos", updatedAt: "2026-09-03T00:00:00.000Z", updatedBy: "u" };
    await overrides.put(catalogOverrideId("fr-FR", "nav.about"), override);

    const all = await status({ locale: "fr-FR" });
    expect(outputs.catalogStatus.parse(all)).toEqual(all);
    expect(all).not.toHaveProperty("localeTags");
    expect(all.counts).toEqual({ keys: 4, untranslated: 1, overridden: 1, matching: 4 });
    expect(keys(all)).toEqual(["footer.legal", "nav.about", "nav.blank", "nav.home"]);
    expect(all.nextCursor).toBeNull();
    expect(keys(await status({ locale: "fr-FR", only: "untranslated" }))).toEqual(["footer.legal"]);
    expect(keys(await status({ locale: "fr-FR", only: "overridden" }))).toEqual(["nav.about"]);
  });

  it("pages by key within a group", async () => {
    const first = await status({ locale: "fr-FR", group: "nav", limit: 2 });
    expect(keys(first)).toEqual(["nav.about", "nav.blank"]);
    expect(first).toMatchObject({ nextCursor: "nav.blank", counts: { matching: 3 } });
    const second = await status({ locale: "fr-FR", group: "nav", limit: 2, cursor: first.nextCursor });
    expect(keys(second)).toEqual(["nav.home"]);
    expect(second.nextCursor).toBeNull();
  });

  it("returns an empty last page for a cursor past the end and resumes after an unknown cursor", async () => {
    const past = await status({ locale: "fr-FR", cursor: "zzz" });
    expect(past.entries).toEqual([]);
    expect(past).toMatchObject({ nextCursor: null, counts: { keys: 4, matching: 4 } });
    expect(keys(await status({ locale: "fr-FR", cursor: "nav.b", limit: 1 }))).toEqual(["nav.blank"]);
    expect(keys(await status({ locale: "fr-FR", group: "missing" }))).toEqual([]);
  });

  it("needs a target locale and valid filters", async () => {
    for (const input of [
      {},
      { locale: "en-US" },
      { locale: "fr-FR", only: "missing" },
      { locale: "fr-FR", limit: 0 },
      { locale: "fr-FR", limit: 501 },
    ]) {
      await expect(status(input)).rejects.toMatchObject({ status: 400 });
    }
    await expect(status({ locale: "it-IT" })).rejects.toMatchObject({ status: 404 });
  });
});
