import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale, type CatalogTranslationOptions } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  translateSegments,
  type TokenUsage,
  type TranslateBatchAttemptEvent,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { createWorkersAIBindingTranslator, ProviderTimeoutError } from "../src/providers/workers-ai.js";
import { prefixReply, promptSegments, type RecordedCall } from "./fixtures/engine/fakes.js";

const NOW = Date.UTC(2026, 0, 1);
const at = (ms: number) => NOW + ms;
const USAGE = { inputTokens: 40, outputTokens: 10 };
const LATE = "DEADLINE_EXCEEDED";

type RunOptions = Pick<
  CatalogTranslationOptions,
  | "translator"
  | "fallbackTranslators"
  | "maxRetries"
  | "retryMinTimeoutMs"
  | "signal"
  | "onRetry"
  | "onBatchAttempt"
  | "validator"
  | "partialResults"
  | "deadline"
> & { concurrency?: number; oneBatch?: boolean };

interface RunResult {
  outcomes: TranslationOutcome[];
  translations: ReadonlyMap<string, string>;
  batchCount: number;
  usage: ReadonlyMap<string, TokenUsage> | undefined;
}

/** Runs `texts`, one batch each unless `oneBatch`, on one of the two paths. Leaves out options that are unset. */
type Run = (texts: string[], options: RunOptions) => Promise<RunResult>;

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT", partialResults: true };

const runSegments: Run = async (texts, { oneBatch, concurrency, ...options }) => {
  // Inline markup is what a translation must keep here, as `{{n}}` is in a catalog.
  const segments = texts.map((text, index) => ({ id: `s${index}`, text: text.replace("{{n}}", "<b>n</b>"), markup: "html" as const }));
  const { maxRetries, retryMinTimeoutMs, ...rest } = options;
  const result = await translateSegments({
    ...base,
    ...rest,
    segments,
    ...(maxRetries === undefined ? {} : { maxRetries }),
    ...(retryMinTimeoutMs === undefined ? {} : { retryMinTimeoutMs }),
    ...(concurrency === undefined ? {} : { concurrency }),
    ...(oneBatch === true ? {} : { groups: segments.map((segment) => [segment]), inputTokenBudget: 1 }),
  });
  return { ...result, outcomes: [...(result.outcomes?.values() ?? [])], usage: result.usage };
};

const runCatalog: Run = async (texts, { oneBatch, concurrency: _sequential, ...options }) => {
  const entries = texts.map((source, index) => ({ key: `k${index}`, source }));
  const result = await translateCatalogEntries({ ...base, ...options, entries, ...(oneBatch === true ? {} : { maxSegmentsPerBatch: 1 }) });
  return { ...result, outcomes: [...(result.outcomes?.values() ?? [])], usage: result.usage };
};

interface Step {
  /** How long the call takes; default 10 ms. */
  ms?: number;
  /** The error it ends with, or the reply; default `PT:` before every text. */
  error?: Error;
  reply?: (call: RecordedCall) => string;
}

/** A model that takes its time. A deaf one never looks at its signal, like the Workers AI binding. */
function timed(steps: Step[], { deaf = false, modelId = "test/timed" } = {}): Translator & { calls: string[][]; aborted: number } {
  const translator = {
    modelId,
    calls: [] as string[][],
    aborted: 0,
    translate: (
      systemPrompt: string,
      userPrompt: string,
      signal?: AbortSignal,
      onResponse?: (info: typeof USAGE) => void,
    ): Promise<string> => {
      const { ms = 10, error, reply = prefixReply("PT:") } = steps[translator.calls.length] ?? {};
      translator.calls.push(promptSegments(userPrompt).map(({ text }) => text));
      return new Promise((resolve, reject) => {
        let running = true;
        const timer = setTimeout(() => {
          running = false;
          onResponse?.(USAGE);
          if (error === undefined) resolve(reply({ systemPrompt, userPrompt }));
          else reject(error);
        }, ms);
        if (deaf) return;
        signal?.addEventListener("abort", () => {
          if (!running) return;
          translator.aborted += 1;
          clearTimeout(timer);
          reject(signal.reason);
        });
      });
    },
  };
  return translator;
}

/** Answers without `{{n}}` or its markup, which fails the check of both paths. */
const loses = (): Step => ({ reply: (call) => prefixReply("PT:")(call).replace(/\{\{\w+\}\}/g, "") });

/** Waits for `run` in fake time and says when it ended. */
async function timeOf<T>(run: Promise<T>): Promise<{ ms: number; result?: T; error?: unknown }> {
  const ended = run.then(
    (result) => ({ ms: Date.now() - NOW, result }),
    (error: unknown) => ({ ms: Date.now() - NOW, error }),
  );
  await vi.advanceTimersByTimeAsync(10_000);
  return ended;
}

const codes = (outcomes: readonly TranslationOutcome[] | undefined) =>
  outcomes?.map((outcome) => (outcome.status === "failed" ? outcome.codes : outcome.translation));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

describe.each([
  ["segments", runSegments, "MARKUP_MISMATCH"],
  ["catalog", runCatalog, "PLACEHOLDER_MISMATCH"],
] as const)("a deadline on the %s path", (_path, run, checkCode) => {
  it.each([0, -5])("makes no call when it has already passed (%i ms from now)", async (ms) => {
    const translator = timed([]);
    const { result, ms: ended } = await timeOf(run(["One", "Two"], { translator, deadline: at(ms), maxRetries: 2 }));
    expect(ended).toBe(0);
    expect(translator.calls).toEqual([]);
    expect(result).toMatchObject({
      batchCount: 0,
      outcomes: [
        { codes: [LATE], attempts: 0 },
        { codes: [LATE], attempts: 0 },
      ],
    });
    expect(result?.usage?.size).toBe(0);
  });

  it.each([
    ["obeys the signal", false],
    ["ignores the signal", true],
  ])("keeps finished batches and cuts a running call to a provider that %s", async (_name, deaf) => {
    const events: TranslateBatchAttemptEvent[] = [];
    const onRetry = vi.fn();
    const translator = timed([{}, { ms: 500 }], { deaf });
    const next = timed([], { modelId: "test/next" });
    const run3 = run(["One", "Two", "Three"], {
      translator,
      fallbackTranslators: [next],
      deadline: at(100),
      maxRetries: 3,
      onRetry,
      onBatchAttempt: (event) => events.push(event),
    });
    const { result, ms } = await timeOf(run3);
    expect(ms).toBe(100);
    expect(codes(result?.outcomes)).toEqual(["PT:One", [LATE], [LATE]]);
    expect(result?.outcomes.map(({ attempts }) => attempts)).toEqual([1, 1, 0]);
    expect(result?.batchCount).toBe(2);
    expect(translator.calls).toEqual([["One"], ["Two"]]);
    expect(translator.aborted).toBe(deaf ? 0 : 1);
    expect(next.calls).toEqual([]);
    expect(onRetry).not.toHaveBeenCalled();
    expect(events.map(({ error }) => (error instanceof Error ? error.name : undefined))).toEqual([undefined, "DeadlineExceededError"]);
    expect(result?.usage?.get("test/timed")).toMatchObject({ calls: 2, unreportedCalls: 1, inputTokens: 40, outputTokens: 10 });
  });

  it("starts no batch when it passes between two of them", async () => {
    const translator = timed([]);
    const { result } = await timeOf(
      run(["One", "Two"], { translator, deadline: at(100), onBatchAttempt: () => vi.setSystemTime(at(150)) }),
    );
    expect(translator.calls).toEqual([["One"]]);
    expect(result).toMatchObject({ batchCount: 1, outcomes: [{ translation: "PT:One" }, { codes: [LATE], attempts: 0 }] });
  });

  it("ignores a late failure of a provider that ignores the signal", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const translator = timed([{ ms: 500, error: new Error("503 late") }], { deaf: true });
    const { result } = await timeOf(run(["One"], { translator, deadline: at(100) }));
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off("unhandledRejection", unhandled);
    expect(codes(result?.outcomes)).toEqual([[LATE]]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("holds for the Workers AI binding, which takes no signal", async () => {
    const translator = createWorkersAIBindingTranslator({
      run: () => new Promise((resolve) => setTimeout(resolve, 500, { response: "late" })),
      modelId: "@cf/test/model",
      maxTokens: 64,
      timeoutMs: 400,
    });
    const { result, ms } = await timeOf(run(["One"], { translator, deadline: at(100), maxRetries: 2 }));
    expect(ms).toBe(100);
    expect(codes(result?.outcomes)).toEqual([[LATE]]);
  });

  it("cuts a retry wait, reporting only the deadline", async () => {
    const events: unknown[] = [];
    const translator = timed([{ error: new Error("503") }]);
    const { result, ms } = await timeOf(
      run(["One"], {
        translator,
        deadline: at(100),
        maxRetries: 2,
        retryMinTimeoutMs: 1000,
        onBatchAttempt: ({ error }) => events.push(error),
      }),
    );
    expect(ms).toBe(100);
    expect(result?.outcomes).toMatchObject([{ codes: [LATE], attempts: 1 }]);
    expect(events).toEqual([expect.objectContaining({ message: "503" })]);
  });

  it("cuts a fallback model's call and never moves past it", async () => {
    const first = timed([{ error: new ModelUnavailableError("test/first") }], { modelId: "test/first" });
    const second = timed([{ ms: 500 }], { modelId: "test/second" });
    const third = timed([], { modelId: "test/third" });
    const { result, ms } = await timeOf(
      run(["One"], { translator: first, fallbackTranslators: [second, third], deadline: at(100), maxRetries: 5 }),
    );
    expect(ms).toBe(100);
    expect(result?.outcomes).toMatchObject([{ codes: [LATE], attempts: 2, modelId: "test/second" }]);
    expect(third.calls).toEqual([]);
  });

  it("cuts a corrective resend, keeping what passed and the code of the failed check", async () => {
    const translator = timed([loses(), { ms: 500 }]);
    const { result, ms } = await timeOf(run(["One", "Two {{n}}"], { translator, oneBatch: true, deadline: at(100), maxRetries: 2 }));
    expect(ms).toBe(100);
    expect(codes(result?.outcomes)).toEqual(["PT:One", [checkCode, LATE]]);
    expect(result?.outcomes[1]).toMatchObject({ attempts: 2, reasons: expect.arrayContaining([expect.stringMatching(/deadline passed/)]) });
    expect([...(result?.translations.values() ?? [])]).toEqual(["PT:One"]);
  });

  it("keeps and checks the half that finished when it passes during an output split", async () => {
    const exhausted = new OutputExhaustedError({ modelId: "test/timed" });
    const translator = timed([{ error: exhausted }, loses(), { ms: 500 }]);
    const onRetry = vi.fn();
    const { result, ms } = await timeOf(
      run(["One", "Two {{n}}", "Three", "Four"], { translator, oneBatch: true, deadline: at(100), maxRetries: 4, onRetry }),
    );
    expect(ms).toBe(100);
    expect(codes(result?.outcomes)).toEqual(["PT:One", [checkCode, LATE], [LATE], [LATE]]);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("leaves a failure that had no call left with its own code", async () => {
    const provider = timed([{ error: new Error("503") }, { ms: 500 }]);
    const check = timed([loses(), { ms: 500 }]);
    const failed = await timeOf(run(["One", "Two"], { translator: provider, deadline: at(100) }));
    expect(codes(failed.result?.outcomes)).toEqual([["PROVIDER_ERROR"], [LATE]]);
    vi.setSystemTime(NOW);
    const rejected = await timeOf(run(["One {{n}}", "Two"], { translator: check, deadline: at(100) }));
    expect(codes(rejected.result?.outcomes)).toEqual([[checkCode], [LATE]]);
  });

  it("starts no retry when only the clock, not yet the timer, says it has passed", async () => {
    const onRetry = vi.fn();
    const translator = timed([{ error: new Error("503") }]);
    const { result, ms } = await timeOf(
      run(["One", "Two"], {
        translator,
        deadline: at(100),
        maxRetries: 3,
        onRetry,
        // Stands for long synchronous work: the clock moves on and no timer gets to run.
        onBatchAttempt: () => vi.setSystemTime(at(150)),
      }),
    );
    expect(ms).toBe(150);
    expect(translator.calls).toEqual([["One"]]);
    expect(codes(result?.outcomes)).toEqual([[LATE], [LATE]]);
    expect(result?.outcomes[0]).toMatchObject({ attempts: 1 });
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("starts no smaller request and announces none when it passed as the model ran out of tokens", async () => {
    const onRetry = vi.fn();
    const translator = timed([{ error: new OutputExhaustedError({ modelId: "test/timed" }) }]);
    const { result } = await timeOf(
      run(["One", "Two"], {
        translator,
        oneBatch: true,
        deadline: at(100),
        maxRetries: 3,
        onRetry,
        onBatchAttempt: () => vi.setSystemTime(at(150)),
      }),
    );
    expect(codes(result?.outcomes)).toEqual([[LATE], [LATE]]);
    expect(translator.calls).toHaveLength(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it("counts a timer that fires a little early as passed", async () => {
    const translator = timed([{}, { ms: 500 }]);
    const pending = run(["One", "Two", "Three"], { translator, deadline: at(100), maxRetries: 2 });
    await vi.advanceTimersByTimeAsync(50);
    vi.setSystemTime(at(40));
    await vi.advanceTimersByTimeAsync(50);
    expect(Date.now()).toBeLessThan(at(100));
    expect(codes((await pending).outcomes)).toEqual(["PT:One", [LATE], [LATE]]);
    expect(translator.calls).toHaveLength(2);
  });

  // Advancing the timers inside the attempt event aborts the controller while Core still handles how that attempt ended.
  it.each([
    ["an answer", {}, 1, ["PT:One"]],
    ["a final error", { error: new Error("503") }, 0, [["PROVIDER_ERROR"]]],
    ["an error with a call left", { error: new Error("503") }, 1, [[LATE]]],
    ["an unavailable model with another next", { error: new ModelUnavailableError("test/timed") }, 1, [[LATE]]],
  ])("treats %s that came first by what it is", async (_name, step, maxRetries, expected) => {
    const next = timed([], { modelId: "test/next" });
    const pending = run(["One"], {
      translator: timed([step]),
      fallbackTranslators: [next],
      maxRetries,
      deadline: at(100),
      onBatchAttempt: () => vi.advanceTimersByTime(200),
    });
    expect(codes((await timeOf(pending)).result?.outcomes)).toEqual(expected);
    expect(next.calls).toEqual([]);
  });

  it("throws a permanent error that came first, even when it passes while Core handles it", async () => {
    const permanent = new PermanentProviderError("401");
    for (const onBatchAttempt of [undefined, () => vi.advanceTimersByTime(200)]) {
      vi.setSystemTime(NOW);
      const translator = timed([{ error: permanent }]);
      const { error } = await timeOf(run(["One", "Two"], { translator, deadline: at(100), maxRetries: 2, onBatchAttempt }));
      expect(error).toBe(permanent);
    }
  });

  it("still retries a provider's own timeout before it", async () => {
    const translator = timed([{ error: new ProviderTimeoutError(10) }, {}]);
    const { result } = await timeOf(run(["One"], { translator, deadline: at(100), maxRetries: 1 }));
    expect(result?.outcomes).toMatchObject([{ translation: "PT:One", attempts: 2 }]);
  });

  it("lets the validator finish, with the caller's signal, and never keeps what it blocked", async () => {
    const { signal } = new AbortController();
    const seen: unknown[] = [];
    const validator: TranslationValidator = async ({ translations, signal: given }) => {
      seen.push(given);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return translations
        .filter(({ segment }) => segment.text === "Two")
        .map(({ segment }) => ({ id: segment.id, severity: "blocking", message: "too formal" }));
    };
    const options = { oneBatch: true, deadline: at(100), signal, validator };
    const retriable = await timeOf(run(["One", "Two"], { ...options, translator: timed([]), maxRetries: 1 }));
    expect(retriable.ms).toBe(310);
    expect(codes(retriable.result?.outcomes)).toEqual(["PT:One", ["BLOCKED_BY_VALIDATOR", LATE]]);
    vi.setSystemTime(NOW);
    const spent = await timeOf(run(["One", "Two"], { ...options, translator: timed([]) }));
    expect(codes(spent.result?.outcomes)).toEqual(["PT:One", ["BLOCKED_BY_VALIDATOR"]]);
    expect(seen).toEqual([signal, signal]);
  });

  it("returns normally without partial results when only the validator outlasts it", async () => {
    const validator: TranslationValidator = () => new Promise((resolve) => setTimeout(resolve, 300, []));
    const { result, error } = await timeOf(run(["One"], { translator: timed([]), deadline: at(100), validator, partialResults: false }));
    expect(error).toBeUndefined();
    expect(codes(result?.outcomes)).toEqual(["PT:One"]);
  });

  it("throws a validator's own error, also when it comes after the deadline", async () => {
    const broken = new Error("validator broke");
    const validator: TranslationValidator = () => new Promise((_resolve, reject) => setTimeout(reject, 300, broken));
    const { error } = await timeOf(run(["One"], { translator: timed([]), deadline: at(100), validator, maxRetries: 2 }));
    expect(error).toBe(broken);
  });

  it("throws without partial results when work was left undone", async () => {
    const translator = timed([{}, { ms: 500 }]);
    const { error, ms } = await timeOf(run(["One", "Two"], { translator, deadline: at(100), maxRetries: 2, partialResults: false }));
    expect(ms).toBe(100);
    expect(error).toHaveProperty("name", "DeadlineExceededError");
  });

  it.each([
    ["before it", 50, 50],
    ["at the same moment, first", 100, 100],
  ])("throws the caller's reason for a cancellation %s", async (_name, cancelAt, expectedMs) => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    setTimeout(() => controller.abort(reason), cancelAt);
    const translator = timed([{ ms: 500 }]);
    const { error, ms } = await timeOf(run(["One"], { translator, deadline: at(100), signal: controller.signal, maxRetries: 2 }));
    expect(error).toBe(reason);
    expect(ms).toBe(expectedMs);
  });

  it("throws the caller's reason when the cancellation comes just after it, or while the validator runs", async () => {
    const reason = new Error("cancelled");
    const during = new AbortController();
    const cutCall: Translator = {
      modelId: "test/cut",
      translate: (_system, _user, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            during.abort(reason);
            reject(signal.reason);
          });
        }),
    };
    const { error } = await timeOf(run(["One"], { translator: cutCall, deadline: at(100), signal: during.signal, maxRetries: 2 }));
    expect(error).toBe(reason);

    vi.setSystemTime(NOW);
    const checking = new AbortController();
    setTimeout(() => checking.abort(reason), 200);
    const validator: TranslationValidator = () => new Promise((resolve) => setTimeout(resolve, 300, []));
    const late = await timeOf(run(["One"], { translator: timed([]), deadline: at(100), signal: checking.signal, validator }));
    expect(late.error).toBe(reason);
  });

  it("throws the caller's reason when both had happened before the call", async () => {
    const reason = new Error("cancelled");
    const translator = timed([]);
    await expect(run(["One"], { translator, deadline: at(-1), signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(translator.calls).toEqual([]);
  });

  it("returns as usual when the caller cancels after the call ended", async () => {
    const controller = new AbortController();
    const { result } = await timeOf(run(["One"], { translator: timed([{ ms: 500 }]), deadline: at(100), signal: controller.signal }));
    controller.abort();
    expect(codes(result?.outcomes)).toEqual([[LATE]]);
  });

  it("leaves no timer or listener behind when the call ends early", async () => {
    const { signal } = new AbortController();
    const added = vi.spyOn(signal, "addEventListener");
    const removed = vi.spyOn(signal, "removeEventListener");
    for (const step of [{}, { error: new PermanentProviderError("401") }]) {
      vi.setSystemTime(NOW);
      const pending = run(["One"], { translator: timed([step]), deadline: at(60_000), signal });
      const ended = pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(10);
      await ended;
      expect(vi.getTimerCount()).toBe(0);
    }
    expect(added).toHaveBeenCalled();
    expect(removed.mock.calls.map(([, listener]) => listener)).toEqual(added.mock.calls.map(([, listener]) => listener));
  });

  it("waits for a deadline beyond the longest timer", async () => {
    const { result } = await timeOf(run(["One"], { translator: timed([]), deadline: at(2 ** 40) }));
    expect(codes(result?.outcomes)).toEqual(["PT:One"]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])("refuses %s", async (deadline) => {
    const translator = timed([]);
    await expect(run(["One"], { translator, deadline })).rejects.toThrow("epoch milliseconds");
    expect(translator.calls).toEqual([]);
  });

  it("changes nothing without the option", async () => {
    const translator = timed([{}, { ms: 500 }]);
    const given: Array<AbortSignal | undefined> = [];
    const { signal } = new AbortController();
    const spy: Translator = {
      modelId: translator.modelId,
      translate: (system, user, requestSignal, onResponse) => {
        given.push(requestSignal);
        return translator.translate(system, user, requestSignal, onResponse);
      },
    };
    const { result, ms } = await timeOf(run(["One", "Two"], { translator: spy, signal }));
    expect(ms).toBe(510);
    expect(codes(result?.outcomes)).toEqual(["PT:One", "PT:Two"]);
    expect(given).toEqual([signal, signal]);
  });
});

describe("a deadline with parallel batches", () => {
  it("keeps the batches that finished and cuts the others at once", async () => {
    const translator = timed([{ ms: 50 }, { ms: 500 }, { ms: 60 }, { ms: 500 }, {}], { deaf: true });
    const { result, ms } = await timeOf(
      runSegments(["One", "Two", "Three", "Four", "Five", "Six"], { translator, deadline: at(65), concurrency: 3, maxRetries: 2 }),
    );
    expect(ms).toBe(65);
    expect(translator.calls).toHaveLength(5);
    expect(codes(result?.outcomes)).toEqual(["PT:One", [LATE], "PT:Three", [LATE], [LATE], [LATE]]);
    expect(result?.batchCount).toBe(5);
  });

  it("still lets a permanent error end the call and cancel the other batches", async () => {
    const permanent = new PermanentProviderError("401");
    const translator = timed([{ ms: 500 }, { ms: 50, error: permanent }]);
    const { error, ms } = await timeOf(runSegments(["One", "Two", "Three"], { translator, deadline: at(100), concurrency: 2 }));
    expect(error).toBe(permanent);
    expect(ms).toBe(50);
    expect(translator.aborted).toBe(1);
    expect(translator.calls).toHaveLength(2);
  });

  it("throws the caller's reason for a cancellation", async () => {
    const controller = new AbortController();
    const reason = new Error("cancelled");
    setTimeout(() => controller.abort(reason), 50);
    const translator = timed([{ ms: 500 }, { ms: 500 }]);
    const pending = runSegments(["One", "Two"], { translator, deadline: at(100), concurrency: 2, signal: controller.signal });
    expect((await timeOf(pending)).error).toBe(reason);
  });
});

describe("a deadline shared by several calls", () => {
  it("ends each call at the same moment, and fills only the finished keys of a locale file", async () => {
    const deadline = at(100);
    const locale = (translator: Translator) =>
      translateUiStringsForLocale({
        ...base,
        translator,
        deadline,
        sourceDict: { save: "Save", open: "Open" },
        localeDict: { save: "", open: "" },
        maxSegmentsPerBatch: 1,
      });
    const first = await timeOf(locale(timed([{ ms: 80 }, { ms: 500 }])).then((result) => ({ result, ms: Date.now() - NOW })));
    expect(first.result?.ms).toBe(100);
    expect(first.result?.result).toMatchObject({ dict: { save: "PT:Save", open: "" }, filled: ["save"], tokenFailures: [] });

    const unused = timed([]);
    const second = await locale(unused);
    expect(unused.calls).toEqual([]);
    expect(second.filled).toEqual([]);
    expect([...(second.outcomes?.values() ?? [])]).toMatchObject([{ codes: [LATE] }, { codes: [LATE] }]);
  });
});
