import { inspect } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";

import { translateCatalogEntries } from "../../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  OutputExhaustedError,
  PermanentProviderError,
  ProviderTimeoutError,
  providerErrorInfo,
  translateBatch,
  translateSegments,
  type Segment,
  type Translator,
} from "../../src/index.js";
import {
  createAnthropicTranslator,
  createWorkersAIBindingTranslator,
  createWorkersAIHttpTranslator,
  ProviderTimeoutError as ProvidersTimeoutError,
} from "../../src/providers/index.js";
import { byteStream, jsonResponse, markerReply, prefixReply, sseResponse } from "../fixtures/engine/fakes.js";

const PLAIN = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const STREAMING = "@cf/zai-org/glm-4.7-flash";
const NOW = Date.parse("2026-06-15T12:00:00Z");
const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT", retryMinTimeoutMs: 0 };

type Respond = (init: RequestInit) => Response | Promise<Response>;
type Extra = { timeoutMs?: number; firstTokenTimeoutMs?: number };
const fetcher =
  (respond: Respond): typeof fetch =>
  async (_url, init) =>
    respond(init ?? {});
const http = (respond: Respond, modelId = PLAIN, extra: Extra = {}) =>
  createWorkersAIHttpTranslator({
    accountId: "a",
    apiToken: "SECRET-KEY",
    modelId,
    maxTokens: 256,
    fetchImpl: fetcher(respond),
    ...extra,
  });
const binding = (run: () => unknown, modelId = PLAIN, extra: Extra = {}) =>
  createWorkersAIBindingTranslator({ modelId, maxTokens: 256, run: async () => run(), ...extra });
const anthropic = (respond: Respond, extra: Extra = {}) =>
  createAnthropicTranslator({ apiKey: "SECRET-KEY", modelId: "claude-test", maxTokens: 256, fetchImpl: fetcher(respond), ...extra });

const caught = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => error,
  );
const fail = (translator: Translator, signal?: AbortSignal) => caught(translator.translate("system", "SECRET-PROMPT", signal));
const infoOf = async (translator: Translator) => providerErrorInfo(await fail(translator));
const rejecting = (error: unknown) => () => Promise.reject(error);

const errorBody = (code: unknown) => ({ success: false, errors: [{ code, message: "nope" }] });
const anthropicBody = (type: unknown) => ({ type: "error", error: { type, message: "nope" } });
const frame = (data: unknown) => `data: ${JSON.stringify(data)}\n\n`;
const chunk = frame({ choices: [{ index: 0, delta: { content: "@@a@@\nOl" }, finish_reason: null }] });
const anthropicChunk = `event: content_block_delta\n${frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Ol" } })}`;

/** A stream that sends `first`, then fails or stays silent. */
const stream = (first: string, then?: unknown): ReadableStream<Uint8Array> => {
  let sent = false;
  return new ReadableStream({
    pull(controller) {
      if (!sent && first !== "") controller.enqueue(new TextEncoder().encode(first));
      else if (then !== undefined) controller.error(then);
      else return new Promise<never>(() => undefined);
      sent = true;
      return undefined;
    },
  });
};
const streamed = (body: ReadableStream) => new Response(body, { headers: { "Content-Type": "text/event-stream" } });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("every kind, on all three paths", () => {
  const PERMANENT = [400, 401, 403, 404, 422];
  const STATUSES: Array<[number, "busy" | "down" | "refused"]> = [
    ...[...PERMANENT, 402, 405, 410, 413].map((status): [number, "refused"] => [status, "refused"]),
    [425, "busy"],
    [429, "busy"],
    [529, "busy"],
    [408, "down"],
    [409, "down"],
    [500, "down"],
    [502, "down"],
    [503, "down"],
    [504, "down"],
    [524, "down"],
  ];

  it.each(STATUSES)("HTTP %i is %s on Workers AI and Anthropic", async (status, kind) => {
    for (const make of [http, anthropic]) {
      const error = await fail(make(() => new Response("<html>oops</html>", { status })));
      expect(providerErrorInfo(error)).toStrictEqual({ kind, status });
      expect(error instanceof PermanentProviderError).toBe(PERMANENT.includes(status));
    }
  });

  it.each([
    [3021, "busy"],
    [3036, "busy"],
    [3040, "busy"],
    [3007, "down"],
    [3008, "down"],
    [3003, "refused"],
    [3006, "refused"],
    [3023, "refused"],
    [3039, "refused"],
    [3041, "refused"],
    [3042, "refused"],
    [5004, "refused"],
    [5005, "refused"],
    [5007, "refused"],
    [5016, "refused"],
    [5018, "refused"],
    [5019, "refused"],
    [5028, "refused"],
    [5035, "refused"],
  ])("binding code %i is %s, without a status", async (code, kind) => {
    for (const model of [PLAIN, STREAMING]) {
      expect(await infoOf(binding(rejecting(new Error(`${code}: nope`)), model))).toStrictEqual({ kind, code: String(code) });
    }
  });

  it.each([
    ["rate_limit_error", 429, "busy"],
    ["overloaded_error", 529, "busy"],
    ["overloaded_error", 503, "busy"],
    ["api_error", 500, "down"],
    ["timeout_error", 504, "down"],
    ["invalid_request_error", 400, "refused"],
    ["authentication_error", 401, "refused"],
    ["billing_error", 402, "refused"],
    ["permission_error", 403, "refused"],
    ["not_found_error", 404, "refused"],
    ["request_too_large", 413, "refused"],
  ])("Anthropic %s with %i is %s", async (type, status, kind) => {
    const info = await infoOf(anthropic(() => jsonResponse(anthropicBody(type), { status })));
    expect(info).toStrictEqual({ kind, status, code: type });
  });
});

describe("codes 3021, 3036 and 3040 on both Workers AI paths", () => {
  const reported = (code: number) => frame({ errors: [{ code, message: "nope" }] });
  const thrown = (code: number) => new Error(`${code}: nope`);
  const modes: Array<[string, (code: number) => Translator, number | undefined]> = [
    ["HTTP 429", (code) => http(() => jsonResponse(errorBody(code), { status: 429 })), 429],
    ["HTTP 500", (code) => http(() => jsonResponse(errorBody(code), { status: 500 })), 500],
    ["HTTP errors inside a 200 reply", (code) => http(() => jsonResponse(errorBody(code))), 200],
    ["HTTP error frame in a stream", (code) => http(() => sseResponse([chunk, reported(code)]), STREAMING), 200],
    ["binding rejection", (code) => binding(rejecting(thrown(code))), undefined],
    ["binding rejection, streaming", (code) => binding(rejecting(thrown(code)), STREAMING), undefined],
    ["binding error frame in a stream", (code) => binding(() => byteStream([chunk, reported(code)]), STREAMING), 200],
    ["binding stream failing before a chunk", (code) => binding(() => stream("", thrown(code)), STREAMING), 200],
    ["binding stream failing partway", (code) => binding(() => stream(chunk, thrown(code)), STREAMING), 200],
  ];

  for (const code of [3021, 3036, 3040]) {
    it.each(modes)(`${code} is busy: %s`, async (_mode, make, status) => {
      expect(await infoOf(make(code))).toStrictEqual({ kind: "busy", code: String(code), ...(status === undefined ? {} : { status }) });
    });
  }
});

describe("other Workers AI codes", () => {
  const read = (...codes: unknown[]) =>
    infoOf(http(() => jsonResponse({ success: false, errors: codes.map((code) => ({ code })) }, { status: 429 })));

  it("reads a code sent as text, keeps an unknown one, and puts a known one first", async () => {
    expect(await read("3036")).toStrictEqual({ kind: "busy", status: 429, code: "3036" });
    expect(await read(9999)).toStrictEqual({ kind: "busy", status: 429, code: "9999" });
    expect(await read(9999, 3040)).toStrictEqual({ kind: "busy", status: 429, code: "3040" });
  });

  it.each([[{ toString: "3040" }], [1e21], [-1], [null]])("leaves out %j, which is not a code", async (code) => {
    expect(await read(code)).toStrictEqual({ kind: "busy", status: 429 });
  });
});

describe("Retry-After", () => {
  const retryAfter = async (make: typeof http | typeof anthropic, value: string, status = 429) => {
    vi.useFakeTimers({ toFake: ["Date"], now: NOW });
    const info = await infoOf(make(() => new Response("{}", { status, headers: { "Retry-After": value } })));
    return info?.retryAfterMs;
  };

  it.each([
    ["20", 20_000],
    ["0", 0],
    ["86400", 86_400_000],
    [new Date(NOW + 90_000).toUTCString(), 90_000],
    ["Monday, 15-Jun-26 12:01:30 GMT", 90_000],
    ["Mon Jun 15 12:01:30 2026", 90_000],
    [new Date(NOW - 90_000).toUTCString(), 0],
    [new Date(NOW).toUTCString(), 0],
  ])("reads %j as %i ms", async (value, expected) => {
    for (const make of [http, anthropic]) {
      for (const status of [429, 503, 529]) expect(await retryAfter(make, value, status)).toBe(expected);
    }
  });

  it.each([
    "",
    "soon",
    "-5",
    "+5",
    "1.5",
    "1e3",
    "0x10",
    "12abc",
    "20, 30",
    "Infinity",
    "NaN",
    "Mon, 99 Foo 2026 99:99:99 GMT",
    "9".repeat(17),
    "9".repeat(400),
    "a".repeat(100_000),
  ])("gives no wait for %j", async (value) => {
    for (const make of [http, anthropic]) {
      expect(await retryAfter(make, value)).toBeUndefined();
    }
  });
});

describe("Anthropic 529 and errors inside a reply", () => {
  it.each([
    ["JSON", () => jsonResponse(anthropicBody("overloaded_error"), { status: 529 }), "overloaded_error"],
    ["HTML", () => new Response("<html>overloaded</html>", { status: 529 }), undefined],
    ["no body", () => new Response(null, { status: 529 }), undefined],
    ["cut-off JSON", () => new Response('{"type":"err', { status: 529 }), undefined],
    ["JSON null", () => new Response("null", { status: 529 }), undefined],
  ])("is busy with %s", async (_name, respond, code) => {
    expect(await infoOf(anthropic(respond))).toStrictEqual({ kind: "busy", status: 529, ...(code === undefined ? {} : { code }) });
  });

  it.each([
    ["overloaded_error", "busy"],
    ["rate_limit_error", "busy"],
    ["api_error", "down"],
    ["invalid_request_error", "refused"],
  ])("classifies a %s event in a stream", async (type, kind) => {
    const respond = () => sseResponse([anthropicChunk, `event: error\n${frame(anthropicBody(type))}`]);
    expect(await infoOf(anthropic(respond, { firstTokenTimeoutMs: 1000 }))).toStrictEqual({ kind, status: 200, code: type });
  });
});

describe("timeouts, lost connections and cut-off streams are down", () => {
  const never = () => new Promise<never>(() => undefined);
  const firstToken = { firstTokenTimeoutMs: 5 };

  it.each([
    ["HTTP", () => http(never, PLAIN, { timeoutMs: 5 })],
    ["binding", () => binding(never, PLAIN, { timeoutMs: 5 })],
    ["Anthropic", () => anthropic(never, { timeoutMs: 5 })],
    ["HTTP stream", () => http(() => streamed(stream("")), STREAMING, firstToken)],
    ["binding stream", () => binding(() => stream(""), STREAMING, firstToken)],
    ["Anthropic stream", () => anthropic(() => streamed(stream("")), firstToken)],
  ])("timeout: %s", async (_path, make) => {
    const error = await fail(make());
    expect(error).toBeInstanceOf(ProviderTimeoutError);
    expect(providerErrorInfo(error)).toStrictEqual({ kind: "down" });
  });

  it.each([
    ["HTTP", http],
    ["binding", binding],
    ["Anthropic", anthropic],
  ])("network error: %s keeps the thrown error", async (_path, make) => {
    const lost = new TypeError("fetch failed");
    const error = await fail(make(rejecting(lost) as () => Promise<never>));
    expect(error).toBe(lost);
    expect(providerErrorInfo(error)).toStrictEqual({ kind: "down" });
  });

  const lost = new TypeError("network connection lost");
  it.each([
    ["HTTP, closed", () => http(() => sseResponse([chunk]), STREAMING)],
    ["HTTP, errored", () => http(() => streamed(stream(chunk, lost)), STREAMING)],
    ["HTTP, broken frame", () => http(() => sseResponse(['data: {"cho\n\n']), STREAMING)],
    ["binding, closed", () => binding(() => byteStream([chunk]), STREAMING)],
    ["binding, errored", () => binding(() => stream(chunk, lost), STREAMING)],
    ["Anthropic, closed", () => anthropic(() => sseResponse([anthropicChunk]), { firstTokenTimeoutMs: 1000 })],
    ["Anthropic, errored", () => anthropic(() => streamed(stream(anthropicChunk, lost)), { firstTokenTimeoutMs: 1000 })],
  ])("cut-off stream: %s", async (_path, make) => {
    expect((await infoOf(make()))?.kind).toBe("down");
  });

  it("reads no code from a lost connection's text over HTTP", async () => {
    const broken = new Error("3040: looks like a binding code");
    expect(await infoOf(http(() => streamed(stream(chunk, broken)), STREAMING))).toStrictEqual({ kind: "down" });
  });

  it("keeps the status and the wait when the error body can't be read", async () => {
    for (const make of [http, anthropic]) {
      const respond = () => new Response(stream("", lost), { status: 429, headers: { "Retry-After": "3" } });
      expect(await infoOf(make(respond))).toStrictEqual({ kind: "busy", status: 429, retryAfterMs: 3000 });
    }
  });
});

describe("the data survives translateBatch and translateSegments", () => {
  const segments: Segment[] = [
    { id: "a", text: "Save" },
    { id: "b", text: "Open" },
  ];
  const busy = { kind: "busy", status: 429, retryAfterMs: 2000 };
  const rateLimited = () => new Response("{}", { status: 429, headers: { "Retry-After": "2" } });
  const reply = () => jsonResponse({ success: true, result: { response: markerReply([["a", "Guardar"]]) } });
  const scripted = (modelId: string, ...answers: Array<(prompt: string) => string | Error>): Translator & { count: number } => ({
    modelId,
    count: 0,
    async translate(_system, userPrompt) {
      const answer = (answers[this.count] ?? answers.at(-1))?.(userPrompt);
      this.count += 1;
      if (typeof answer !== "string") throw answer;
      return answer;
    },
  });
  const rejected = () => Object.assign(new Error("busy"), { providerError: busy });

  it.each([400, 401, 403, 404, 422])("a permanent %i stops at one call", async (status) => {
    for (const make of [http, anthropic]) {
      const fetches = vi.fn(() => new Response("{}", { status }));
      const error = await caught(translateBatch({ ...base, segments, translator: make(fetches), maxRetries: 2 }));
      expect(error).toBeInstanceOf(PermanentProviderError);
      expect(providerErrorInfo(error)).toStrictEqual({ kind: "refused", status });
      expect(fetches).toHaveBeenCalledTimes(1);
    }
  });

  it.each([408, 413, 425, 429, 500, 503, 529])("%i is still retried, and the last data is thrown", async (status) => {
    for (const make of [http, anthropic]) {
      const fetches = vi.fn(() => new Response("{}", { status }));
      const error = await caught(translateBatch({ ...base, segments, translator: make(fetches), maxRetries: 2 }));
      expect(providerErrorInfo(error)?.status).toBe(status);
      expect(fetches).toHaveBeenCalledTimes(3);
    }
  });

  it("is thrown after an output split, and after a fallback model", async () => {
    const split = scripted("a", () => new OutputExhaustedError({ modelId: "a" }), rejected);
    const thrown = await caught(translateBatch({ ...base, segments, translator: split, maxRetries: 2 }));
    expect(providerErrorInfo(thrown)).toStrictEqual(busy);

    const down = http(() => new Response("{}", { status: 503 }));
    const fallback = anthropic(rateLimited);
    const options = { ...base, segments, translator: down, fallbackTranslators: [fallback], maxRetries: 3 };
    expect(providerErrorInfo(await caught(translateBatch(options)))).toStrictEqual(busy);
    expect(providerErrorInfo(await caught(translateSegments(options)))).toStrictEqual(busy);
    const { outcomes } = await translateSegments({ ...options, partialResults: true });
    for (const id of ["a", "b"]) expect(outcomes?.get(id)).toMatchObject({ status: "failed", providerError: busy });
  });

  it.each([1, 2])("gives each outcome its own batch's data at concurrency %i", async (concurrency) => {
    const respond: Respond = (init) => {
      const body = String(init.body);
      if (body.includes("@@b@@")) return rateLimited();
      if (body.includes("@@c@@")) return new Response("{}", { status: 503 });
      return reply();
    };
    const all = [...segments, { id: "c", text: "Close" }];
    const { outcomes } = await translateSegments({
      ...base,
      segments: all,
      groups: all.map((segment) => [segment]),
      inputTokenBudget: 1,
      translator: http(respond),
      concurrency,
      partialResults: true,
    });
    expect(outcomes?.get("a")).not.toHaveProperty("providerError");
    expect(outcomes?.get("b")).toMatchObject({ codes: ["PROVIDER_ERROR"], providerError: busy });
    expect(outcomes?.get("c")).toMatchObject({ codes: ["PROVIDER_ERROR"], providerError: { kind: "down", status: 503 } });
  });

  it("is in the outcome when a corrective resend fails, and on the catalog path", async () => {
    const marked: Segment[] = [{ id: "a", text: "Read <b>this</b>", markup: "html" }];
    const resend = scripted("a", () => markerReply([["a", "sem marcas"]]), rejected);
    const { outcomes } = await translateSegments({ ...base, segments: marked, translator: resend, maxRetries: 1, partialResults: true });
    expect(outcomes?.get("a")).toMatchObject({ codes: ["MARKUP_MISMATCH", "PROVIDER_ERROR"], providerError: busy });

    const catalog = await translateCatalogEntries({
      ...base,
      entries: [{ key: "save", source: "Save" }],
      translator: http(rateLimited),
      partialResults: true,
    });
    expect(catalog.outcomes?.get("save")).toMatchObject({ status: "failed", providerError: busy });
  });

  it("is absent once a retry works, or when something else ended the work", async () => {
    const run = async (translator: Translator, deadline?: number) => {
      const options = { ...base, segments: [segments[0]!], translator, maxRetries: 1, partialResults: true };
      return (await translateSegments({ ...options, ...(deadline === undefined ? {} : { deadline }) })).outcomes?.get("a");
    };
    const recovered = await run(scripted("a", rejected, (userPrompt) => prefixReply("PT:")({ systemPrompt: "", userPrompt })));
    expect(recovered?.status).toBe("translated");
    expect(recovered).not.toHaveProperty("providerError");

    const unusable = await run(scripted("a", rejected, () => "@@other@@\nOutra"));
    expect(unusable).toMatchObject({ status: "failed" });
    expect(unusable).not.toHaveProperty("providerError");

    const late = await run(
      http(() => new Promise<never>(() => undefined)),
      Date.now() + 20,
    );
    expect(late).toMatchObject({ codes: ["DEADLINE_EXCEEDED"] });
    expect(late).not.toHaveProperty("providerError");
  });
});

describe("cancellation is not a provider failure", () => {
  const never = () => new Promise<never>(() => undefined);
  const long = { firstTokenTimeoutMs: 5000 };
  const stop = new Error("stopped by the caller");
  const hanging = (signal: AbortSignal | null | undefined) =>
    new ReadableStream({
      start(controller) {
        signal?.addEventListener("abort", () => controller.error(signal.reason));
      },
    });

  it.each([
    ["HTTP", () => http((init) => new Promise((_ok, no) => init.signal?.addEventListener("abort", () => no(init.signal?.reason))))],
    ["binding with a timeout", () => binding(never, PLAIN, { timeoutMs: 5000 })],
    ["Anthropic", () => anthropic((init) => new Response(hanging(init.signal)))],
    ["HTTP, reading an error body", () => http((init) => new Response(hanging(init.signal), { status: 429 }))],
    ["HTTP stream", () => http(() => streamed(stream(chunk)), STREAMING, long)],
    ["binding stream", () => binding(() => stream(chunk), STREAMING, long)],
    ["Anthropic stream", () => anthropic(() => streamed(stream(anthropicChunk)), long)],
  ])("%s", async (_path, make) => {
    for (const reason of [stop, new DOMException("caller's own limit", "TimeoutError")]) {
      const controller = new AbortController();
      setTimeout(() => controller.abort(reason), 5);
      const error = await fail(make(), controller.signal);
      expect(error).toBe(reason);
      expect(providerErrorInfo(error)).toBeUndefined();
    }
  });

  // The binding takes no signal, so without a deadline its own answer still arrives, after the caller gave up.
  it("leaves a binding rejection that arrives after the abort unmarked", async () => {
    const controller = new AbortController();
    const late = () => new Promise((_ok, no) => setTimeout(() => no(new Error("3040: nope")), 10));
    setTimeout(() => controller.abort(stop), 5);
    expect(providerErrorInfo(await fail(binding(late), controller.signal))).toBeUndefined();
  });

  it("stays unmarked through the translate calls, even while waiting to retry a busy provider", async () => {
    for (const call of [translateBatch, translateSegments]) {
      const controller = new AbortController();
      const respond = () => {
        setTimeout(() => controller.abort(stop), 5);
        return new Response("{}", { status: 429 });
      };
      const options = { ...base, segments: [{ id: "a", text: "Save" }], translator: http(respond), signal: controller.signal };
      const error = await caught(call({ ...options, maxRetries: 2, retryMinTimeoutMs: 60_000, partialResults: true } as never));
      expect(error).toBe(stop);
      expect(providerErrorInfo(error)).toBeUndefined();
    }
  });
});

describe("what was there before is unchanged", () => {
  it("keeps messages and classes", async () => {
    const init = { status: 503, statusText: "Service Unavailable" };
    const respond = () => new Response("try later", init);
    await expect(http(respond).translate("s", "u")).rejects.toThrow(
      "[polystella] Workers AI request failed: 503 Service Unavailable\ntry later",
    );
    await expect(anthropic(respond).translate("s", "u")).rejects.toThrow(
      "[polystella] Anthropic request failed: 503 Service Unavailable\ntry later",
    );
    const inside = await fail(http(() => jsonResponse(errorBody(3040))));
    expect((inside as Error).message).toBe('[polystella] Workers AI returned errors: [{"code":3040,"message":"nope"}]');
    expect((inside as Error).constructor).toBe(Error);
    expect(inspect(inside)).not.toContain("providerError");
    expect(ProvidersTimeoutError).toBe(ProviderTimeoutError);
  });

  class BindingError extends Error {}
  it.each([
    ["an Error subclass", new BindingError("3040: nope")],
    ["a frozen Error", Object.freeze(new Error("3040: nope"))],
    ["a string", "3040: nope"],
    ["null", null],
    ["undefined", undefined],
  ])("rethrows %s from the binding as it was", async (_name, thrown) => {
    for (const model of [PLAIN, STREAMING]) expect(await fail(binding(rejecting(thrown), model))).toBe(thrown);
  });

  it("classifies a custom translator's errors, and nothing else", () => {
    const own = { kind: "busy", status: 429, retryAfterMs: 20_000 };
    expect(providerErrorInfo(Object.assign(new Error("x"), { providerError: own }))).toStrictEqual(own);
    expect(providerErrorInfo(new PermanentProviderError("x"))).toStrictEqual({ kind: "refused" });
    expect(providerErrorInfo(new ProviderTimeoutError(5))).toStrictEqual({ kind: "down" });
    const junk = [null, undefined, "3040: x", 429, {}, new Error("request failed: 429"), new OutputExhaustedError({ modelId: "m" })];
    const malformed = [null, "busy", {}, { kind: "slow" }].map((providerError) => ({ providerError }));
    for (const value of [...junk, ...malformed]) expect(providerErrorInfo(value)).toBeUndefined();
  });

  it("says nothing about a reply that can't be used or that ran out of tokens", async () => {
    const empty = await fail(anthropic(() => jsonResponse({ content: [] })));
    const full = await fail(anthropic(() => jsonResponse({ content: [], stop_reason: "max_tokens" })));
    const cut = await fail(binding(() => ({ choices: [{ message: { content: "Ol" }, finish_reason: "length" }] })));
    for (const error of [empty, full, cut]) expect(providerErrorInfo(error)).toBeUndefined();
  });
});

describe("no key, prompt or reply text gets into the data", () => {
  const leak = "SECRET-KEY SECRET-PROMPT SECRET-BODY";
  const body = (code: unknown) => ({ success: false, errors: [{ code, message: leak }] });
  const typed = (type: unknown) => ({ type: "error", error: { type, message: leak } });
  const hostile: unknown[] = [leak, "SECRET-KEY", "3040 SECRET-BODY", { nested: leak }, [leak], null, 3040.5];
  const headers = { "Retry-After": leak, "x-request-id": leak };
  const makers: Array<[string, (value: unknown) => Translator]> = [
    ["HTTP status", (code) => http(() => jsonResponse(body(code), { status: 429, statusText: leak, headers }))],
    ["HTTP 200", (code) => http(() => jsonResponse(body(code), { headers }))],
    ["HTTP stream", (code) => http(() => sseResponse([frame(body(code))]), STREAMING)],
    ["binding", (code) => binding(rejecting(new Error(`${String(code)}: ${leak}`)))],
    ["Anthropic status", (type) => anthropic(() => jsonResponse(typed(type), { status: 529, headers }))],
    ["Anthropic stream", (type) => anthropic(() => sseResponse([frame(typed(type))]), { firstTokenTimeoutMs: 1000 })],
  ];

  it.each(makers)("%s", async (_path, make) => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    for (const value of hostile) {
      const error = (await fail(make(value))) as Error;
      expect(JSON.stringify(providerErrorInfo(error) ?? {})).not.toContain("SECRET");
      // Everything own on the error except its message and stack, which could already quote the reply.
      const added = Object.getOwnPropertyNames(error).filter((name) => !["message", "stack", "cause"].includes(name));
      expect(JSON.stringify(added.map((name) => (error as unknown as Record<string, unknown>)[name]))).not.toContain("SECRET");
    }
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });
});

it.each<[string, Record<string, unknown>, unknown]>([
  ["text for numbers", { kind: "busy", status: "429", retryAfterMs: "soon" }, { kind: "busy" }],
  ["numbers out of range", { kind: "down", status: 42, retryAfterMs: -1 }, { kind: "down" }],
  ["values that aren't finite", { kind: "down", status: Number.NaN, retryAfterMs: Infinity }, { kind: "down" }],
  ["a code that isn't text", { kind: "busy", status: 429, code: 3021, retryAfterMs: 5 }, { kind: "busy", status: 429, retryAfterMs: 5 }],
  ["an unknown field", { kind: "down", body: "SECRET" }, { kind: "down" }],
  ["an unknown kind", { kind: "tired", status: 429 }, undefined],
])("leaves out what a custom translator gets wrong: %s", (_name, providerError, expected) => {
  expect(providerErrorInfo(Object.assign(new Error("x"), { providerError }))).toStrictEqual(expected);
});

describe("an error whose class already says what happened isn't marked down", () => {
  it.each([
    ["HTTP", http],
    ["binding", binding],
    ["Anthropic", anthropic],
  ])("%s", async (_path, make) => {
    const thrown = async (error: Error) => {
      const caughtError = await fail(make(rejecting(error) as () => Promise<never>));
      expect(caughtError).toBe(error);
      return providerErrorInfo(caughtError);
    };
    expect(await thrown(new PermanentProviderError("3040: no"))).toStrictEqual({ kind: "refused" });
    expect(await thrown(new OutputExhaustedError({ modelId: "m" }))).toBeUndefined();
  });
});
