import { describe, expect, it } from "vitest";

import { createPolystellaClient, PolystellaApiError } from "../src/api.js";

interface Call {
  url: string;
  method: string | undefined;
  signal: AbortSignal | null | undefined;
  headers: Headers;
  body: unknown;
}

function setup(respond: () => Response = () => Response.json({ success: true, data: { ok: 1 } })) {
  const calls: Call[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method,
      signal: init?.signal,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return respond();
  };
  const client = createPolystellaClient({ baseUrl: "https://example.com", token: "ec_pat_x", fetch: fetchMock });
  return { calls, client };
}

const BASE = "https://example.com/_emdash/api/plugins/polystella";

describe("Polystella client", () => {
  it("POSTs a JSON body with the bearer token to the route", async () => {
    const { calls, client } = setup();
    const result = await client.startBatchJob({ collection: "posts", locales: ["fr-FR"], publish: true });
    expect(result).toEqual({ ok: 1 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: `${BASE}/batch/start`,
      method: "POST",
      body: { collection: "posts", locales: ["fr-FR"], publish: true },
    });
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer ec_pat_x");
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
  });

  it("forwards a per-call abort signal", async () => {
    const { calls, client } = setup();
    const controller = new AbortController();
    await client.listBatchJobs({ signal: controller.signal });
    await client.exportCatalog("fr-FR");
    expect(calls[0]?.signal).toBe(controller.signal);
    expect(calls[1]?.signal).toBeUndefined();
  });

  it("sends the right route and body for each method", async () => {
    const { calls, client } = setup();
    await client.listBatchJobs();
    await client.getCatalog();
    await client.getCatalog({ locale: "fr-FR" });
    await client.exportCatalog("fr-FR");
    await client.cancelBatchJob("job-1");
    await client.checkBatchEntries({ collection: "posts", entryIds: ["a"] });
    await client.getCollectionPolicy("posts");
    await client.translateText({ text: "Hi", targetLocale: "fr-FR", model: "model-a" });
    await client.translateEntry({ collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "check" });
    expect(calls.map(({ url, body }) => [url.slice(BASE.length + 1), body])).toEqual([
      ["batch/jobs", {}],
      ["catalog", {}],
      ["catalog", { locale: "fr-FR" }],
      ["catalog/export", { locale: "fr-FR" }],
      ["batch/cancel", { jobId: "job-1" }],
      ["batch/check", { collection: "posts", entryIds: ["a"] }],
      ["policy", { collection: "posts" }],
      ["translation-sandbox", { text: "Hi", targetLocale: "fr-FR", model: "model-a" }],
      ["translate-entry", { collection: "posts", sourceEntryId: "src-1", targetLocale: "fr-FR", fields: ["title"], action: "check" }],
    ]);
    expect(calls.every(({ method }) => method === "POST")).toBe(true);
  });

  it("throws PolystellaApiError with the status, EmDash code and message from an error envelope", async () => {
    const { client } = setup(() =>
      Response.json({ success: false, error: { code: "FORBIDDEN", message: "no admin switch" } }, { status: 403 }),
    );
    const error = await client.listBatchJobs().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PolystellaApiError);
    expect(error).toMatchObject({ name: "PolystellaApiError", status: 403, code: "FORBIDDEN", message: "no admin switch" });
  });

  it("throws a generic error when the body is not JSON or not an envelope", async () => {
    const html = setup(() => new Response("<html>Bad gateway</html>", { status: 502 }));
    await expect(html.client.retryBatchJob({ jobId: "j" })).rejects.toMatchObject({
      status: 502,
      code: undefined,
      message: "batch/retry failed with HTTP 502",
    });
    const odd = setup(() => Response.json({ hello: "world" }, { status: 500 }));
    await expect(odd.client.listBatchResults({ jobId: "j" })).rejects.toBeInstanceOf(PolystellaApiError);
  });
});
