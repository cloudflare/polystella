import { inspect } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { translateCatalogEntries } from "../../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  isPermanentProviderError,
  OutputExhaustedError,
  PermanentProviderError,
  providerErrorInfo,
  ProviderTimeoutError,
  translateBatch,
  translateSegments,
  type ProviderErrorInfo,
  type Translator,
} from "../../src/index.js";
import {
  createAnthropicTranslator,
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
  ProviderTimeoutError as ProvidersTimeoutError,
} from "../../src/providers/index.js";

const STREAMED = "@cf/zai-org/glm-5";
const KEY = "sk-secret-key";
const settings = { maxTokens: 64, modelId: "test/model" };
const answering = (body: unknown, init: ResponseInit = {}): typeof fetch =>
  vi.fn(async () => new Response(typeof body === "string" ? body : JSON.stringify(body), init));
const streaming = (event: unknown) => answering(`data: ${JSON.stringify(event)}\n\n`, { headers: { "Content-Type": "text/event-stream" } });

const workersHttp = (fetchImpl: typeof fetch, modelId = settings.modelId) =>
  createWorkersAIHttpTranslator({ ...settings, modelId, accountId: "account", apiToken: KEY, fetchImpl });
const anthropic = (fetchImpl: typeof fetch, extra = {}) =>
  createAnthropicTranslator({ ...settings, modelId: "claude-test", apiKey: KEY, fetchImpl, ...extra });
const binding = (run: () => Promise<unknown>, extra = {}) => createWorkersAIBindingTranslator({ ...settings, run, ...extra });

const failureOf = (translator: Translator, signal?: AbortSignal): Promise<unknown> =>
  translator.translate("system words", "user words", signal).then(
    () => expect.unreachable("the call should fail"),
    (error: unknown) => error,
  );
const infoOf = async (translator: Translator) => providerErrorInfo(await failureOf(translator));
const workersBody = (...codes: unknown[]) => ({ success: false, errors: codes.map((code) => ({ code, message: "words" })) });
const anthropicBody = (type: string) => ({ type: "error", error: { type, message: "words" } });

afterEach(() => {
  vi.useRealTimers();
});

describe("the kind and status of an HTTP error", () => {
  const kinds: [ProviderErrorInfo["kind"], number[]][] = [
    ["busy", [425, 429, 529]],
    ["down", [408, 409, 500, 502, 503, 504]],
    ["refused", [400, 401, 402, 403, 404, 405, 410, 413, 422]],
  ];
  it.each(kinds.flatMap(([kind, statuses]) => statuses.map((status) => [status, kind] as const)))("%i is %s", async (status, kind) => {
    for (const create of [workersHttp, anthropic]) {
      const error = await failureOf(create(answering("not JSON", { status })));
      expect(providerErrorInfo(error)).toEqual({ kind, status });
      expect(isPermanentProviderError(error)).toBe([400, 401, 403, 404, 422].includes(status));
    }
  });
});

describe("Retry-After", () => {
  const wait = async (value: string) =>
    (await infoOf(workersHttp(answering({}, { status: 429, headers: { "Retry-After": value } }))))?.retryAfterMs;

  it("is read as seconds or as a date", async () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 5, 10, 0, 0), toFake: ["Date"] });
    expect(await wait("0")).toBe(0);
    expect(await wait("30")).toBe(30_000);
    expect(await wait("Mon, 05 Jan 2026 10:01:30 GMT")).toBe(90_000);
    expect(await wait("Monday, 05-Jan-26 10:01:30 GMT")).toBe(90_000);
    expect(await wait("Mon, 05 Jan 2026 09:00:00 GMT")).toBe(0);
  });

  it.each(["", "-5", "1.5", "soon", "Mon, soon GMT", "5 apples", "9".repeat(400)])("is left out when it is %j", async (value) => {
    expect(await wait(value)).toBeUndefined();
  });

  it("comes with an Anthropic 529 too", async () => {
    const answer = answering(anthropicBody("overloaded_error"), { status: 529, headers: { "Retry-After": "12" } });
    expect(await infoOf(anthropic(answer))).toEqual({ kind: "busy", status: 529, code: "overloaded_error", retryAfterMs: 12_000 });
  });
});

describe("provider codes", () => {
  const codes: [number, ProviderErrorInfo["kind"]][] = [
    [3021, "busy"],
    [3036, "busy"],
    [3040, "busy"],
    [3007, "down"],
    [3046, "down"],
    [5007, "refused"],
    [5035, "refused"],
  ];
  it.each(codes)("Workers AI %i is %s over HTTP, in a reply and through the binding", async (number, kind) => {
    const code = String(number);
    // The code decides, whatever the status says.
    expect(await infoOf(workersHttp(answering(workersBody(number), { status: 500 })))).toEqual({ kind, status: 500, code });
    expect(await infoOf(workersHttp(answering(workersBody(number))))).toEqual({ kind, status: 200, code });
    const thrown = Object.assign(new Error(`${number}: words`), { name: "AiError" });
    for (const modelId of [settings.modelId, STREAMED]) {
      const error = await failureOf(binding(() => Promise.reject(thrown), { modelId }));
      expect(error).toBe(thrown);
      expect(error).toMatchObject({ name: "AiError", message: `${number}: words` });
      expect(providerErrorInfo(error)).toEqual({ kind, code });
    }
  });

  it("reads a code as text, keeps an unknown one, and puts a known one first", async () => {
    const read = (...list: unknown[]) => infoOf(workersHttp(answering(workersBody(...list), { status: 429 })));
    expect(await read("3036")).toEqual({ kind: "busy", status: 429, code: "3036" });
    expect(await read(9999)).toEqual({ kind: "busy", status: 429, code: "9999" });
    expect(await read(9999, 3040)).toEqual({ kind: "busy", status: 429, code: "3040" });
  });

  it.each([
    ["rate_limit_error", "busy"],
    ["overloaded_error", "busy"],
    ["api_error", "down"],
    ["authentication_error", "refused"],
  ])("Anthropic %s is %s in a reply that streams", async (code, kind) => {
    const translator = anthropic(streaming(anthropicBody(code)), { idleTimeoutMs: 1000 });
    expect(await infoOf(translator)).toEqual({ kind, status: 200, code });
  });

  it("reads an error a Workers AI stream reports", async () => {
    const event = { errors: [{ code: 3040, message: "words" }] };
    expect(await infoOf(workersHttp(streaming(event), STREAMED))).toEqual({ kind: "busy", status: 200, code: "3040" });
  });
});

describe("failures without an answer", () => {
  it("are down: a lost connection, a timeout, a stream that ends early, an unknown binding error", async () => {
    const lost = new TypeError("fetch failed");
    const error = await failureOf(workersHttp(() => Promise.reject(lost)));
    expect(error).toBe(lost);
    const translators = [
      workersHttp(() => Promise.reject(lost)),
      anthropic(() => Promise.reject(new TypeError("fetch failed"))),
      binding(() => new Promise(() => undefined), { timeoutMs: 5 }),
      workersHttp(streaming({ choices: [{ delta: { content: "Olá" } }] }), STREAMED),
      binding(() => Promise.reject(new Error("Error 3021: words"))),
    ];
    for (const translator of translators) expect(await infoOf(translator)).toEqual({ kind: "down" });
  });

  it("keep ProviderTimeoutError, which the root entry exports too", async () => {
    expect(ProviderTimeoutError).toBe(ProvidersTimeoutError);
    expect(await failureOf(binding(() => new Promise(() => undefined), { timeoutMs: 5 }))).toBeInstanceOf(ProviderTimeoutError);
  });

  it("say nothing for cancellation, an unusable reply or another error", async () => {
    const caller = new AbortController();
    const stop = binding(async () => {
      caller.abort(new Error("stop"));
      throw new Error("3040: words");
    });
    expect(providerErrorInfo(await failureOf(stop, caller.signal))).toBeUndefined();
    expect(await infoOf(workersHttp(answering({ result: {} })))).toBeUndefined();
    expect(await infoOf(workersHttp(answering({ choices: [{ finish_reason: "length" }] })))).toBeUndefined();
    for (const other of [new Error("x"), new OutputExhaustedError({ modelId: "m" }), "3040: words", null, { providerError: "busy" }]) {
      expect(providerErrorInfo(other)).toBeUndefined();
    }
  });

  it("pass on an error that can't be changed as it is", async () => {
    const frozen = Object.freeze(new Error("3040: words"));
    expect(await failureOf(binding(() => Promise.reject(frozen)))).toBe(frozen);
  });
});

describe("an error a custom translator throws", () => {
  it("can carry its own data, and a permanent one is refused without any", () => {
    const providerError: ProviderErrorInfo = { kind: "busy", retryAfterMs: 5 };
    expect(providerErrorInfo(Object.assign(new Error("x"), { providerError }))).toBe(providerError);
    expect(providerErrorInfo(new PermanentProviderError("x"))).toEqual({ kind: "refused" });
  });
});

describe("Core's calls", () => {
  const call = {
    segments: [{ id: "a", text: "Hello" }],
    glossary: EMPTY_GLOSSARY,
    sourceLocale: "en-US",
    targetLocale: "pt-BR",
    maxRetries: 1,
  };
  const limited = () => answering(workersBody(3021), { status: 429, headers: { "Retry-After": "30" } });
  const expected = { kind: "busy", status: 429, code: "3021", retryAfterMs: 30_000 };

  it.each([["translateBatch", translateBatch] as const, ["translateSegments", translateSegments] as const])(
    "%s throws an error that still has the data, after its retries",
    async (_name, translate) => {
      const fetchImpl = limited();
      const error = await translate({ ...call, translator: workersHttp(fetchImpl) }).catch((caught: unknown) => caught);
      expect(providerErrorInfo(error)).toEqual(expected);
      expect(fetchImpl).toHaveBeenCalledTimes(2);
      const lost = await translate({ ...call, translator: binding(() => Promise.reject(new Error("3036: words"))) }).catch(
        (caught: unknown) => caught,
      );
      expect(providerErrorInfo(lost)).toEqual({ kind: "busy", code: "3036" });
    },
  );

  it("translateSegments and a catalog fill put it in the outcome with partial results", async () => {
    const options = { ...call, partialResults: true };
    const { outcomes } = await translateSegments({ ...options, translator: workersHttp(limited()) });
    expect(outcomes?.get("a")).toMatchObject({ status: "failed", codes: ["PROVIDER_ERROR"], providerError: expected });
    const entries = [{ key: "a", source: "Hello" }];
    const filled = await translateCatalogEntries({ ...options, entries, translator: workersHttp(limited()) });
    expect(filled.outcomes?.get("a")).toMatchObject({ status: "failed", codes: ["PROVIDER_ERROR"], providerError: expected });
    const plain: Translator = { modelId: "m", translate: () => Promise.reject(new Error("x")) };
    const unknown = await translateSegments({ ...options, translator: plain });
    expect(unknown.outcomes?.get("a")).not.toHaveProperty("providerError");
  });

  it("a permanent error still stops at once, partial results or not", async () => {
    const fetchImpl = answering({}, { status: 401 });
    const error = await translateSegments({ ...call, partialResults: true, translator: workersHttp(fetchImpl) }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(PermanentProviderError);
    expect(providerErrorInfo(error)).toEqual({ kind: "refused", status: 401 });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("what the data can hold", () => {
  it("never holds text from the key, the request or the reply", async () => {
    const hostile = [KEY, { toString: KEY }, [KEY], `3040${KEY}`, 1e21, -1, null];
    for (const code of hostile) {
      expect(await infoOf(workersHttp(answering(workersBody(code), { status: 503 })))).toEqual({ kind: "down", status: 503 });
      expect(await infoOf(workersHttp(answering(workersBody(code))))).toEqual({ kind: "down", status: 200 });
    }
    const error = await failureOf(anthropic(answering(anthropicBody(KEY), { status: 503, headers: { "Retry-After": KEY } })));
    expect(providerErrorInfo(error)).toEqual({ kind: "down", status: 503 });
    expect(await infoOf(binding(() => Promise.reject(new Error(`3040: ${KEY}`))))).toEqual({ kind: "busy", code: "3040" });
  });

  it("adds nothing to a printed error or its message", async () => {
    const error = (await failureOf(workersHttp(answering("details", { status: 429, statusText: "Slow" })))) as Error;
    expect(error.message).toBe("[polystella] Workers AI request failed: 429 Slow\ndetails");
    expect(inspect(error)).not.toContain("providerError");
    expect(Object.keys(error)).toEqual([]);
  });
});
