// Web APIs only: tests/client.test.ts runs this on the source with SQLite, and tests/workerd/client.test.ts on the built package
// with D1 and R2. The client under test is the one scripts/generate-client.mjs writes from openapi.json.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { Entity } from "../../src/index.js";
import type { SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { previewing, project, readingEverything } from "../fixtures.js";
import type { Client, CreateClient } from "./client-types.js";

export interface GeneratedClient {
  createClient: CreateClient;
  ApiError: abstract new (...args: never[]) => Error & { status: number; response: Response; details: unknown };
}

export interface ClientHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
  loadClient(): Promise<GeneratedClient>;
  /** The client of `listing503(openapi.json)`. */
  loadClientListing503(): Promise<GeneratedClient>;
}

const ORIGIN = "https://constellation.test";
const KEY_HEADER = "Idempotency-Key";

export function defineClientScenario(host: ClientHost, runtime: string): void {
  let createClient: CreateClient;
  let ApiError: GeneratedClient["ApiError"];
  let listed503: GeneratedClient;

  beforeAll(async () => {
    ({ createClient, ApiError } = await host.loadClient());
    listed503 = await host.loadClientListing503();
  });

  /** The error of a call that must be refused. */
  async function refusal(call: Promise<unknown>, type = ApiError) {
    const error: unknown = await call.then(
      () => expect.fail("the call wasn't refused"),
      (reason: unknown) => reason,
    );
    if (!(error instanceof type)) throw error;
    return { status: error.status, message: error.message, headers: error.response.headers, details: error.details };
  }

  describe(`the generated client against an app ${runtime}`, () => {
    let fetchFromApp: typeof fetch;
    let key = "";
    let client: Client;
    /** The model waits for this before it answers. */
    let held: Promise<void> = Promise.resolve();
    let modelCalls = 0;

    beforeAll(async () => {
      const app = readingEverything(previewing(host.createConstellation))({
        ...host.storage(),
        admins: ["inger@example.com"],
        identity: async (request) => (request.headers.has("authorization") ? null : { email: "inger@example.com" }),
        models: { available: [{ id: "alpha" }] },
        log: () => undefined,
        translator: () => ({
          modelId: "alpha",
          async translate(_system, prompt) {
            modelCalls++;
            await held;
            const parts = prompt.split(/^@@([^@\n]+)@@$/m).slice(1);
            // "Hello" comes back without whatever else the text had, so a placeholder beside it is lost.
            return parts
              .flatMap((id, i) => {
                if (i % 2 !== 0) return [];
                const text = (parts[i + 1] ?? "").trim();
                return [`@@${id}@@\n${text.includes("Hello") ? "Hallo" : `Übersetzt: ${text}`}\n`];
              })
              .join("\n");
          },
        }),
      });
      fetchFromApp = async (input, init) => app.fetch(new Request(input, init));

      const post = async (path: string, body: unknown) => {
        const headers = { "content-type": "application/json" };
        const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: JSON.stringify(body) }));
        expect(response.status, await response.clone().text()).toBe(200);
        return (await response.json()) as { drafts: unknown[]; key: { secret: string } };
      };
      const items: Entity[] = [
        { kind: "project", value: project("blog", ["de-DE", "fr-FR"]) },
        { kind: "dnt", value: { id: "d", scope: { project: "blog", source: "all", locale: "global" }, term: "PolyStella" } },
      ];
      const { drafts } = await post("/api/drafts", { items: items.map((after) => ({ after, base: null })) });
      await post("/api/publish", { drafts, note: "" });
      const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate", "glossary:read"] }];
      ({ secret: key } = (await post("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })).key);
      client = createClient({ baseUrl: ORIGIN, token: key, fetch: fetchFromApp });
    });

    it("answers health and readiness", async () => {
      expect(await client.getHealth()).toEqual({ status: "ok" });
      expect(await client.getReadiness()).toEqual({ status: "ready" });
    });

    it("translates, with the answer's requestId in its X-Request-Id", async () => {
      let requestId: string | null = null;
      const answer = await client.translate(
        { content: "Goodbye", targetLocales: ["de-DE"] },
        { onResponse: (response) => (requestId = response.headers.get("x-request-id")) },
      );
      expect(answer).toMatchObject({
        requestId,
        status: "success",
        results: { "de-DE": { status: "success", content: "Übersetzt: Goodbye" } },
      });
    });

    it("gives a partial answer as an answer", async () => {
      const content = { greeting: "Hello {{name}}", bye: "Goodbye" };
      const answer = await client.translate({ format: "catalog", content, targetLocales: ["de-DE"] });
      expect(answer.status).toBe("partial");
      expect(answer.results["de-DE"]).toMatchObject({
        status: "partial",
        content: { bye: "Übersetzt: Goodbye" },
        errors: [{ code: "PLACEHOLDER_MISMATCH" }],
      });
    });

    it("throws a refusal with its status, code and requestId", async () => {
      const refused = await refusal(client.translate({ content: "Goodbye", targetLocales: ["en"] }));
      expect(refused.status).toBe(400);
      expect(refused.details).toMatchObject({ code: "SAME_LOCALE", requestId: refused.headers.get("x-request-id") });
      expect(refused.message).toBe((refused.details as { error: string }).error);

      const signedOut = createClient({ baseUrl: ORIGIN, token: "cst_wrong", fetch: fetchFromApp });
      const unknown = await refusal(signedOut.translate({ content: "Goodbye", targetLocales: ["de-DE"] }));
      expect(unknown.status).toBe(401);
      expect(unknown.details).toMatchObject({ requestId: unknown.headers.get("x-request-id") });
    });

    it("throws a translation where no text succeeded, with each language's reasons, after one request", async () => {
      let requests = 0;
      const counted = createClient({
        baseUrl: ORIGIN,
        token: key,
        fetch: (input, init) => {
          requests++;
          return fetchFromApp(input, init);
        },
      });
      // The fake model loses both placeholders.
      const content = { greeting: "Hello {{name}}", title: "Hello {{title}}" };
      const failed = await refusal(counted.translate({ format: "catalog", content, targetLocales: ["de-DE", "fr-FR"] }));
      const reasons = {
        status: "failed",
        errors: ["greeting", "title"].map((segment) => ({ code: "PLACEHOLDER_MISMATCH", segment, message: expect.any(String) })),
      };
      expect(failed.status).toBe(500);
      expect(failed.details).toMatchObject({
        code: "TRANSLATION_FAILED",
        status: "failed",
        requestId: failed.headers.get("x-request-id"),
        results: { "de-DE": reasons, "fr-FR": reasons },
      });
      expect(requests).toBe(1);
    });

    it("sends Idempotency-Key as a per-call header, and lets the caller read the 409's Retry-After", async () => {
      let release = (): void => undefined;
      held = new Promise((resolve) => (release = resolve));
      const before = modelCalls;
      const request = { content: "Once only", targetLocales: ["de-DE"] };
      const send = () => client.translate(request, { headers: { [KEY_HEADER]: "once" } });
      const first = send();
      try {
        // Longer than the default second: a busy machine or D1 can need it before the model is called.
        await vi.waitFor(() => expect(modelCalls).toBe(before + 1), { timeout: 4000 });
        const waiting = await refusal(send());
        expect(waiting.status).toBe(409);
        expect(waiting.details).toMatchObject({ code: "REQUEST_IN_PROGRESS" });
        expect(waiting.headers.get("retry-after")).toBe("5");
      } finally {
        release();
      }
      const { requestId } = await first;
      expect(await send()).toMatchObject({ replayOf: requestId });
      expect(modelCalls).toBe(before + 1);
    });

    it("gets a glossary bundle, the latest and an exact release", async () => {
      const bundle = await client.getGlossaryBundle({ project: "blog", source: "default" });
      expect(bundle).toMatchObject({ release: 1, source: "default", locales: { "de-DE": { doNotTranslate: ["PolyStella"] } } });
      expect(await client.getGlossaryBundleRelease({ project: "blog", source: "default", release: 1 })).toEqual(bundle);
      // A release that isn't there, so the number is what was asked for.
      const unreleased = await refusal(client.getGlossaryBundleRelease({ project: "blog", source: "default", release: 2 }));
      expect(unreleased.status).toBe(404);
      const missing = await refusal(client.getGlossaryBundle({ project: "blog", source: "nope" }));
      expect(missing.status).toBe(404);
    });

    it("works without a token when the host's fetch signs in", async () => {
      const signing = createClient({
        baseUrl: ORIGIN,
        fetch: (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set("authorization", `Bearer ${key}`);
          return fetchFromApp(input, { ...init, headers });
        },
      });
      const answer = await signing.translate({ content: "Goodbye", targetLocales: ["de-DE"] });
      expect(answer.status).toBe("success");
    });
  });

  describe(`what the generated client sends and accepts ${runtime}`, () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** A host's fetch that records what it gets and answers `body`. */
    function recording(body: unknown = { status: "ok" }, status = 200) {
      const sent: { url: string; init: RequestInit; headers: Headers }[] = [];
      const fetch: typeof globalThis.fetch = async (input, init = {}) => {
        sent.push({ url: input instanceof Request ? input.url : String(input), init, headers: new Headers(init.headers) });
        return Response.json(body, { status });
      };
      return { sent, fetch };
    }
    const translation = { content: "Goodbye", targetLocales: ["de-DE"] };

    it("sends an explicit token as a Bearer token", async () => {
      const { sent, fetch } = recording();
      const client = createClient({ baseUrl: `${ORIGIN}/`, token: "secret", fetch });
      await client.getHealth();
      await client.translate(translation);
      expect(sent.map(({ url }) => url)).toEqual([`${ORIGIN}/health`, `${ORIGIN}/api/v1/translate`]);
      expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual(["Bearer secret", "Bearer secret"]);
    });

    it("refuses an empty token, or one that isn't a string, before sending anything", () => {
      const { sent, fetch } = recording();
      for (const token of ["", null as unknown as string]) {
        expect(() => createClient({ baseUrl: ORIGIN, token, fetch })).toThrow(TypeError);
        expect(() => createClient({ baseUrl: ORIGIN, token, fetch })).toThrow("token must be a non-empty string, or left out");
      }
      expect(sent).toEqual([]);
    });

    it("sends no Authorization header without a token", async () => {
      const { sent, fetch } = recording();
      for (const client of [
        createClient({ baseUrl: ORIGIN, fetch }),
        createClient({ baseUrl: ORIGIN, token: undefined as unknown as string, fetch }),
      ]) {
        await client.getHealth();
        await client.translate(translation);
        await client.getGlossaryBundle({ project: "blog", source: "default" });
      }
      expect(sent).toHaveLength(6);
      expect(sent.filter(({ headers }) => headers.has("authorization"))).toEqual([]);
    });

    it("uses the host's fetch, and the global one only without it", async () => {
      const global = recording();
      vi.stubGlobal("fetch", global.fetch);
      const own = recording();
      await createClient({ baseUrl: ORIGIN, fetch: own.fetch }).getHealth();
      expect([own.sent.length, global.sent.length]).toEqual([1, 0]);
      await createClient({ baseUrl: ORIGIN }).getHealth();
      expect([own.sent.length, global.sent.length]).toEqual([1, 1]);
    });

    it("lets a call's header win over the client's and over the token", async () => {
      const { sent, fetch } = recording();
      const client = createClient({ baseUrl: ORIGIN, token: "secret", fetch, headers: { "x-team": "client", "x-kept": "client" } });
      await client.translate(translation, { headers: { "X-Team": "call", Authorization: "Bearer call", [KEY_HEADER]: "k-1" } });
      const { headers } = sent[0] as (typeof sent)[number];
      expect(["x-team", "x-kept", "authorization", KEY_HEADER].map((name) => headers.get(name))).toEqual([
        "call",
        "client",
        "Bearer call",
        "k-1",
      ]);
    });

    it("gives an abort signal to fetch, and passes its error on", async () => {
      const controller = new AbortController();
      let got: AbortSignal | null | undefined;
      const client = createClient({
        baseUrl: ORIGIN,
        fetch: (_input, init) => {
          got = init?.signal;
          return new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
        },
      });
      const call = client.translate(translation, { signal: controller.signal });
      expect(got).toBe(controller.signal);
      controller.abort();
      await expect(call).rejects.toMatchObject({ name: "AbortError" });
    });

    // The server doesn't answer 503 yet, and openapi.json doesn't list it for translate.
    const usage = { calls: 3, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningTokens: 0, complete: false };
    const failedLocale = {
      status: "failed",
      modelsUsed: [],
      warnings: [],
      errors: [{ code: "PROVIDER_ERROR", message: "m", segment: "1" }],
      usage,
      cache: { hits: 0, misses: 1, bypassed: 0 },
    };
    it.each([
      ["a refusal", { error: "Busy. Try again later", code: "A_LATER_CODE", requestId: "r", retryAfterSeconds: 7 }],
      [
        "a failed translation",
        {
          error: "Nothing could be translated",
          code: "A_LATER_CODE",
          requestId: "r",
          retryAfterSeconds: 7,
          status: "failed",
          results: { "de-DE": failedLocale },
          usage,
        },
      ],
    ])("lets the caller read %s answered with a listed 503 and Retry-After, after one request", async (_shape, body) => {
      let requests = 0;
      const client = listed503.createClient({
        baseUrl: ORIGIN,
        fetch: async () => {
          requests++;
          return Response.json(body, { status: 503, headers: { "retry-after": "7" } });
        },
      });
      const failed = await refusal(client.translate(translation), listed503.ApiError);
      expect(failed.status).toBe(503);
      expect(failed.message).toBe(body.error);
      expect(failed.details).toEqual(body);
      expect(failed.headers.get("retry-after")).toBe("7");
      expect(requests).toBe(1);
    });

    it("keeps codes and fields it doesn't know", async () => {
      const answer = {
        requestId: "r",
        status: "partial",
        later: { kept: true },
        results: { "de-DE": { status: "partial", errors: [{ code: "A_LATER_CODE", message: "m", later: 1 }] } },
      };
      const client = createClient({ baseUrl: ORIGIN, fetch: recording(answer).fetch });
      expect(await client.translate(translation)).toEqual(answer);

      const body = { error: "A later refusal", code: "A_LATER_CODE", requestId: "r", later: 1 };
      // 400 is a status the document lists for translate, 429 one it doesn't.
      const listed = await refusal(createClient({ baseUrl: ORIGIN, fetch: recording(body, 400).fetch }).translate(translation));
      expect(listed).toMatchObject({ status: 400, message: "A later refusal", details: body });
      const unlisted = await refusal(createClient({ baseUrl: ORIGIN, fetch: recording(body, 429).fetch }).translate(translation));
      // Forge leaves the body of a status the document doesn't list as text.
      expect(unlisted).toMatchObject({ status: 429, message: "A later refusal", details: JSON.stringify(body) });
    });
  });
}
