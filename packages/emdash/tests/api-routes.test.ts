import { PluginRouteError, type PluginContentItem, type RouteContext } from "emdash";
import { describe, expect, it } from "vitest";

import { createPolystellaClient, PolystellaApiError } from "../src/api.js";
import { POLYSTELLA_API_BASE, type BatchJobView } from "../src/contracts.js";
import { REST_OPERATIONS } from "../src/operations.js";
import { createPluginRoutes } from "../src/server/routes/routes.js";
import { context, createKv, createStorage, dependencies, options } from "./route-fixtures.js";

interface AgentStartReply {
  success: boolean;
  data?: { started: boolean; summary?: string; confirm?: string; job?: BatchJobView };
  error?: { code: string; message: string };
}

const SOURCE: PluginContentItem = {
  id: "src-1",
  type: "posts",
  slug: "hello",
  status: "published",
  data: { title: "Hello" },
  createdAt: "2026-09-01T00:00:00.000Z",
  updatedAt: "2026-09-02T00:00:00.000Z",
  locale: "en-US",
  publishedAt: null,
  scheduledAt: null,
  draftRevisionId: null,
};

// The client's fetch calls the real plugin route handlers. Auth is out of scope: every request runs as the
// fixture admin. Model, queue and content writes are fakes.
function site({ queue = true }: { queue?: boolean } = {}) {
  const kv = createKv();
  const batch = { jobs: createStorage(), results: createStorage() };
  const queued: unknown[] = [];
  const modelCalls: string[] = [];
  const env: Record<string, unknown> = {
    AI: {
      run: async (model: string) => {
        modelCalls.push(model);
        return { response: "@@sandbox:0@@\nBonjour" };
      },
    },
    ...(queue
      ? { BATCH_QUEUE: { sendBatch: async (messages: Array<{ body: unknown }>) => queued.push(...messages.map(({ body }) => body)) } }
      : {}),
  };
  const routes = createPluginRoutes(options(), {
    ...dependencies(env),
    withContentRuntime: async () => {
      throw new Error("content writes are not expected");
    },
  });

  const routeContext = (input: unknown, request: Request): RouteContext => {
    const base = context(input, kv, batch);
    base.request = request;
    base.schema = {
      listCollections: async () => [],
      getCollection: async (slug) =>
        slug === "posts"
          ? {
              slug: "posts",
              label: "Posts",
              labelSingular: "Post",
              description: null,
              supports: [],
              hasSeo: false,
              titleField: "title",
              dateField: null,
              urlPattern: null,
              routable: true,
              hidden: false,
              fields: [
                {
                  slug: "title",
                  label: "Title",
                  type: "string",
                  required: false,
                  unique: false,
                  searchable: false,
                  indexed: false,
                  translatable: true,
                  sortOrder: 0,
                },
              ],
            }
          : null,
    };
    base.content = {
      get: async (_collection, id) => (id === SOURCE.id ? structuredClone(SOURCE) : null),
      getRevision: async () => null,
      getTranslations: async (_collection, id) => ({
        translationGroup: id,
        translations: [{ id: SOURCE.id, locale: SOURCE.locale, slug: SOURCE.slug, status: SOURCE.status, updatedAt: SOURCE.updatedAt }],
      }),
      list: async () => ({ items: [], hasMore: false }),
    };
    return base;
  };

  // A simulated EmDash reply envelope, not the host's dispatcher: results become `{ success: true, data }` and a
  // PluginRouteError becomes `{ success: false, error }` with its status. Any other error fails the test.
  const transport: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { origin, pathname } = new URL(request.url);
    if (origin !== "https://example.com" || !pathname.startsWith(`${POLYSTELLA_API_BASE}/`)) {
      throw new Error(`unexpected request to ${request.url}`);
    }
    const target = routes[pathname.slice(POLYSTELLA_API_BASE.length + 1)];
    if (target === undefined)
      return Response.json({ success: false, error: { code: "NOT_FOUND", message: "Plugin route not found" } }, { status: 404 });
    if (target.methods !== undefined && !target.methods.some((method) => method === request.method)) {
      return Response.json({ success: false, error: { code: "METHOD_NOT_ALLOWED", message: "Method not allowed" } }, { status: 405 });
    }
    try {
      return Response.json({
        success: true,
        data: await target.handler(routeContext(await request.json().catch(() => undefined), request)),
      });
    } catch (error) {
      if (!(error instanceof PluginRouteError)) throw error;
      return Response.json({ success: false, error: { code: error.code, message: error.message } }, { status: error.status });
    }
  };

  const client = createPolystellaClient({ baseUrl: "https://example.com", token: "ec_pat_test", fetch: transport });
  // The MCP tools' routes have no client method; agents reach them over the same envelope.
  const post = async (name: string, body: unknown): Promise<AgentStartReply> =>
    (
      await transport(`https://example.com${POLYSTELLA_API_BASE}/${name}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json() as Promise<AgentStartReply>;
  const enable = () => kv.set("settings:collectionPolicies", { posts: { fields: ["title"] } });
  return { kv, queued, modelCalls, client, post, enable };
}

const caught = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected the call to fail");
    },
    (error: unknown) => error,
  );

describe("Polystella client against the real routes", () => {
  it("returns the data of reads that match the documented REST outputs", async () => {
    const { client, enable } = site();
    await enable();

    const jobs = await client.listBatchJobs();
    expect(REST_OPERATIONS.listBatchJobs.output.parse(jobs)).toMatchObject({ jobs: [], queueEnabled: true });

    const catalog = await client.getCatalog({ locale: "fr-FR" });
    expect(REST_OPERATIONS.getCatalog.output.parse(catalog)).toMatchObject({ defaultLocale: "en-US", locale: "fr-FR" });
    expect(catalog.entries).toEqual([expect.objectContaining({ key: "greeting", source: "Hello", deployed: "Bonjour", override: null })]);

    const exported = await client.exportCatalog("fr-FR");
    expect(REST_OPERATIONS.exportCatalog.output.parse(exported)).toMatchObject({ filePath: "src/i18n/fr-FR.json" });
    expect(JSON.parse(exported.json)).toEqual({ greeting: "Bonjour" });

    const policy = await client.getCollectionPolicy("posts");
    expect(REST_OPERATIONS.getCollectionPolicy.output.parse(policy)).toMatchObject({ enabled: true, fields: ["title"] });
  });

  it("translates text with a mocked model", async () => {
    const { client, modelCalls } = site();
    const result = await client.translateText({ text: "Hello", targetLocale: "fr-FR", model: "model-b" });
    expect(REST_OPERATIONS.translateText.output.parse(result)).toMatchObject({ translation: "Bonjour" });
    expect(modelCalls).toEqual(["model-b"]);
  });

  it("starts, lists, cancels and retries a batch job", async () => {
    const { client, enable, queued } = site();
    await enable();

    const job = await client.startBatchJob({ collection: "posts", locales: ["fr-FR"], entryIds: ["a", "b"] });
    expect(REST_OPERATIONS.startBatchJob.output.parse(job)).toMatchObject({ status: "running", total: 2, publish: false });
    expect(queued).toHaveLength(2);
    expect((await client.listBatchJobs()).jobs.map(({ id }) => id)).toEqual([job.id]);
    expect(REST_OPERATIONS.listBatchResults.output.parse(await client.listBatchResults({ jobId: job.id }))).toEqual({
      results: [],
      nextCursor: null,
    });

    expect(await client.cancelBatchJob(job.id)).toMatchObject({ id: job.id, status: "cancelled" });
    const retry = await client.retryBatchJob({ jobId: job.id });
    expect(REST_OPERATIONS.retryBatchJob.output.parse(retry)).toMatchObject({ retryOf: job.id, total: 2, status: "running" });
    expect(queued).toHaveLength(4);
  });

  it("throws PolystellaApiError with the route's status, code and message", async () => {
    const { client, enable } = site();
    await enable();
    const job = await client.startBatchJob({ collection: "posts", locales: ["fr-FR"], entryIds: ["a"] });
    await client.cancelBatchJob(job.id);

    const cases: Array<[() => Promise<unknown>, { status: number; code: string; message: unknown }]> = [
      [
        () => client.cancelBatchJob(job.id),
        { status: 409, code: "CONFLICT", message: "The job is already cancelled, so there is nothing to cancel." },
      ],
      [() => client.cancelBatchJob("missing"), { status: 404, code: "NOT_FOUND", message: "batch job not found" }],
      [() => client.exportCatalog("en-US"), { status: 400, code: "BAD_REQUEST", message: expect.stringContaining("source locale") }],
      [
        () => client.startBatchJob({ collection: "pages", locales: ["fr-FR"], entryIds: ["a"] }),
        { status: 403, code: "FORBIDDEN", message: "PolyStella is not enabled for this collection" },
      ],
    ];
    for (const [call, expected] of cases) {
      const error = await caught(call());
      expect(error).toBeInstanceOf(PolystellaApiError);
      expect(error).toMatchObject(expected);
    }
  });

  it("passes a route's own error code through", async () => {
    const unavailable = site({ queue: false });
    await unavailable.enable();
    const unavailableError = await caught(unavailable.client.startBatchJob({ collection: "posts", locales: ["fr-FR"], entryIds: ["a"] }));
    expect(unavailableError).toBeInstanceOf(PolystellaApiError);
    expect(unavailableError).toMatchObject({ status: 503, code: "BATCH_QUEUE_UNAVAILABLE" });
  });
});

describe("plan and confirmation over the real routes", () => {
  it("checks before acting without calling the model or writing content", async () => {
    const { client, enable, modelCalls, queued } = site();
    await enable();

    const check = await client.checkBatchEntries({ collection: "posts", entryIds: ["src-1", "missing"] });
    expect(REST_OPERATIONS.checkBatchEntries.output.parse(check).entries).toEqual([
      expect.objectContaining({ entryId: "src-1", problem: null }),
      expect.objectContaining({ entryId: "missing", problem: expect.stringContaining("No entry") }),
    ]);

    const plan = await client.translateEntry({
      collection: "posts",
      sourceEntryId: "src-1",
      targetLocale: "fr-FR",
      fields: ["title"],
      action: "check",
    });
    expect(REST_OPERATIONS.translateEntry.output.parse(plan)).toMatchObject({
      outcome: "checked",
      target: { exists: false },
      fits: true,
      partCount: 1,
    });
    expect(modelCalls).toEqual([]);
    expect(queued).toEqual([]);
    expect((await client.listBatchJobs()).jobs).toEqual([]);
  });

  it("lets a REST admin publish and replace at once, with no confirm step", async () => {
    const { client, enable } = site();
    await enable();
    const job = await client.startBatchJob({
      collection: "posts",
      locales: ["fr-FR"],
      entryIds: ["a"],
      publish: true,
      updateExisting: true,
    });
    expect(job).toMatchObject({ status: "running", publish: true, updateExisting: true });
  });

  it("carries an agent's refusal, plan and confirm round-trip in the envelope, then the client sees the job", async () => {
    const { client, enable, kv, post, queued } = site();
    await enable();
    const request = { collection: "posts", locales: ["fr-FR"], entryIds: ["a"], publish: true };

    expect(await post("agent/batch-start", request)).toMatchObject({ success: false, error: { code: "FORBIDDEN" } });
    await kv.set("settings:translation", { agentsMayPublish: true });

    const planned = await post("agent/batch-start", request);
    expect(planned).toMatchObject({
      success: true,
      data: { started: false, summary: expect.stringContaining("published"), confirm: expect.stringMatching(/^[0-9a-f]{32}$/) },
    });
    expect((await client.listBatchJobs()).jobs).toEqual([]);
    expect(queued).toEqual([]);

    const started = await post("agent/batch-start", { ...request, confirm: planned.data?.confirm });
    expect(started).toMatchObject({ success: true, data: { started: true, job: { publish: true } } });
    expect((await client.listBatchJobs()).jobs.map(({ id }) => id)).toEqual([started.data?.job?.id]);
  });
});
