import { getEventListeners } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale, type CatalogTranslationOptions } from "../src/catalog/translate.js";
import {
  EMPTY_GLOSSARY,
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  translateSegments,
  type Glossary,
  type TokenUsage,
  type TranslateBatchAttemptEvent,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { createWorkersAIBindingTranslator, ProviderTimeoutError } from "../src/providers/workers-ai.js";
import { markerReply, prefixReply, promptSegments, type RecordedCall } from "./fixtures/engine/fakes.js";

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
  | "maxPromptTokens"
> & { glossary?: Glossary; concurrency?: number; oneBatch?: boolean };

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
function timed(
  steps: Step[] | ((texts: string[], call: number) => Step | undefined),
  { deaf = false, modelId = "test/timed" } = {},
): Translator & { calls: string[][]; starts: number[]; aborted: number } {
  const translator = {
    modelId,
    calls: [] as string[][],
    starts: [] as number[],
    aborted: 0,
    translate: (
      systemPrompt: string,
      userPrompt: string,
      signal?: AbortSignal,
      onResponse?: (info: typeof USAGE) => void,
    ): Promise<string> => {
      const texts = promptSegments(userPrompt).map(({ text }) => text);
      const step = typeof steps === "function" ? steps(texts, translator.calls.length) : steps[translator.calls.length];
      const { ms = 10, error, reply = prefixReply("PT:") } = step ?? {};
      translator.calls.push(texts);
      translator.starts.push(Date.now());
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
    expect(onRetry).not.toHaveBeenCalled();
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

  it("throws the caller's reason when both come while Core handles a final error", async () => {
    const reason = new Error("cancelled");
    for (const error of [new PermanentProviderError("401"), new Error("503")]) {
      vi.setSystemTime(NOW);
      const controller = new AbortController();
      const onBatchAttempt = () => {
        vi.advanceTimersByTime(200);
        controller.abort(reason);
      };
      const options = { translator: timed([{ error }]), deadline: at(100), signal: controller.signal, onBatchAttempt };
      expect((await timeOf(run(["One"], options))).error).toBe(reason);
    }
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

const paths = [
  ["segments", runSegments, "MARKUP_MISMATCH", "<b>n</b>"],
  ["catalog", runCatalog, "PLACEHOLDER_MISMATCH", "{{n}}"],
] as const;

describe.each(paths)("without a deadline on the %s path", (_path, run) => {
  const timeline = (events: TranslateBatchAttemptEvent[]) =>
    events.map(({ modelId, error }) => [modelId, error instanceof Error ? error.message : "ok"]);

  it("retries a provider error, announcing the retry and counting both calls", async () => {
    const events: TranslateBatchAttemptEvent[] = [];
    const onRetry = vi.fn();
    const translator = timed([{ error: new Error("503") }]);
    const { result } = await timeOf(run(["One"], { translator, maxRetries: 2, onRetry, onBatchAttempt: (event) => events.push(event) }));
    expect(result?.outcomes).toMatchObject([{ translation: "PT:One", attempts: 2 }]);
    expect(result?.batchCount).toBe(1);
    expect(timeline(events)).toEqual([
      ["test/timed", "503"],
      ["test/timed", "ok"],
    ]);
    expect(onRetry.mock.calls.map(([retry]) => [retry.attempt, retry.totalAttempts, retry.error.message])).toEqual([[1, 3, "503"]]);
    expect(result?.usage?.get("test/timed")).toMatchObject({ calls: 2, unreportedCalls: 0 });
  });

  it("throws the last error once the calls are spent, announcing the retries before it", async () => {
    const failure = new Error("503");
    const onRetry = vi.fn();
    const translator = timed([{ error: failure }, { error: failure }, { error: failure }]);
    const { error } = await timeOf(run(["One"], { translator, maxRetries: 2, onRetry, partialResults: false }));
    expect(error).toBe(failure);
    expect(translator.calls).toHaveLength(3);
    expect(onRetry).toHaveBeenCalledTimes(2);

    const partial = await timeOf(run(["One"], { translator: timed([{ error: failure }, { error: failure }]), maxRetries: 1 }));
    expect(partial.result?.outcomes).toMatchObject([{ codes: ["PROVIDER_ERROR"], attempts: 2 }]);
    expect(partial.result?.batchCount).toBe(1);
  });

  it("moves to the fallback model after a confirmed unavailable one, with the retry announced", async () => {
    const events: TranslateBatchAttemptEvent[] = [];
    const onRetry = vi.fn();
    const first = timed([{ error: new ModelUnavailableError("test/first") }], { modelId: "test/first" });
    const second = timed([], { modelId: "test/second" });
    const { result } = await timeOf(
      run(["One"], {
        translator: first,
        fallbackTranslators: [second],
        maxRetries: 3,
        onRetry,
        onBatchAttempt: (event) => events.push(event),
      }),
    );
    expect(result?.outcomes).toMatchObject([{ translation: "PT:One", attempts: 2, modelId: "test/second" }]);
    expect(timeline(events)).toEqual([
      ["test/first", '[polystella] model "test/first" is unavailable'],
      ["test/second", "ok"],
    ]);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect([...(result?.usage ?? [])].map(([modelId, { calls }]) => [modelId, calls])).toEqual([
      ["test/first", 1],
      ["test/second", 1],
    ]);
  });

  it("splits after output exhaustion within the one call budget, announcing the split", async () => {
    const onRetry = vi.fn();
    const translator = timed([{ error: new OutputExhaustedError({ modelId: "test/timed" }) }]);
    const { result } = await timeOf(run(["One", "Two", "Three"], { translator, oneBatch: true, maxRetries: 3, onRetry }));
    expect(translator.calls).toEqual([["One", "Two", "Three"], ["One", "Two"], ["Three"]]);
    expect(codes(result?.outcomes)).toEqual(["PT:One", "PT:Two", "PT:Three"]);
    expect(result?.outcomes.map(({ attempts }) => attempts)).toEqual([2, 2, 2]);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(result?.batchCount).toBe(1);
  });
});

describe("without a deadline, parallel resends that share one budget", () => {
  // Long wrong answers make the resend prompt too big for one request, so each message goes in its own request.
  const wrongFirst: Step = {
    reply: ({ userPrompt }) =>
      markerReply(
        promptSegments(userPrompt).map(({ id, text }) => [id, /Two|Four/.test(text) ? `PT:${"plain ".repeat(150)}` : `PT:${text}`]),
      ),
  };
  const texts = ["One", "Two {{n}}", "Three", "Four {{n}}"];
  const options = { oneBatch: true, concurrency: 2, maxPromptTokens: 700 };

  it("sends each split resend with the one call left for it, in parallel", async () => {
    const events: TranslateBatchAttemptEvent[] = [];
    const translator = timed([wrongFirst]);
    const { result } = await timeOf(
      runSegments(texts, { ...options, translator, maxRetries: 2, onBatchAttempt: (event) => events.push(event) }),
    );
    expect(translator.calls.map((sent) => sent.length)).toEqual([4, 1, 1]);
    expect(codes(result?.outcomes)).toEqual(["PT:One", "PT:Two <b>n</b>", "PT:Three", "PT:Four <b>n</b>"]);
    expect(result?.outcomes.map(({ attempts }) => attempts)).toEqual([1, 2, 1, 2]);
    expect(result?.batchCount).toBe(3);
    expect(events).toHaveLength(3);
  });

  it("leaves the message that finds the budget spent with its failed check", async () => {
    const translator = timed([wrongFirst]);
    const { result } = await timeOf(runSegments(texts, { ...options, translator, maxRetries: 1 }));
    expect(translator.calls).toHaveLength(2);
    expect(codes(result?.outcomes)).toEqual(["PT:One", "PT:Two <b>n</b>", "PT:Three", ["MARKUP_MISMATCH"]]);
    expect(result?.outcomes.map(({ attempts }) => attempts)).toEqual([1, 2, 1, 1]);
    expect(result?.batchCount).toBe(2);
  });
});

interface Script {
  name: string;
  texts: string[];
  steps: Step[];
  /** A second model that takes over after the first one is confirmed unavailable. */
  fallback?: boolean;
  oneBatch?: boolean;
  retryMinTimeoutMs?: number;
}

const unavailable = new ModelUnavailableError("test/timed");
const outOfTokens = new OutputExhaustedError({ modelId: "test/timed" });
const sweepTexts = ["One {{n}}", "Two", "Three {{n}}"];
// Each script ends well with enough calls, so any miss in a sweep comes from the deadline.
const scripts: Script[] = [
  { name: "replies that pass", texts: sweepTexts, steps: [{}, { ms: 25 }, {}] },
  { name: "a reply that fails its check", texts: sweepTexts, steps: [loses(), { ms: 15 }] },
  { name: "a 503 and a backoff wait", texts: sweepTexts, steps: [{ error: new Error("503"), ms: 5 }], retryMinTimeoutMs: 20 },
  { name: "output exhaustion", texts: [...sweepTexts, "Four"], steps: [{ error: outOfTokens }], oneBatch: true },
  { name: "an unavailable model", texts: sweepTexts, steps: [{ error: unavailable }, { ms: 30 }], fallback: true },
  { name: "all of them", texts: sweepTexts, steps: [{ error: new Error("503") }, loses(), { error: outOfTokens }], oneBatch: true },
];

describe.each(paths)("a deadline at every moment of a run on the %s path", (path, run, _checkCode, placeholder) => {
  it.each(scripts.flatMap((script) => (path === "segments" ? [1, 3] : [1]).map((concurrency) => ({ ...script, concurrency }))))(
    "keeps every message either translated or failed with $name, $concurrency at a time",
    async ({ texts, steps, fallback, oneBatch, retryMinTimeoutMs, concurrency }) => {
      const expected = texts.map((text) => `PT:${text.replace("{{n}}", placeholder)}`);
      const sweep = async (deadline: number | undefined, deaf: boolean, partialResults: boolean) => {
        vi.setSystemTime(NOW);
        const events: TranslateBatchAttemptEvent[] = [];
        const translator = timed(steps, { deaf });
        const next = timed([], { deaf, modelId: "test/next" });
        const pending = run(texts, {
          translator,
          deadline,
          partialResults,
          maxRetries: 4,
          concurrency,
          ...(oneBatch === true ? { oneBatch } : {}),
          ...(retryMinTimeoutMs === undefined ? {} : { retryMinTimeoutMs }),
          ...(fallback === true ? { fallbackTranslators: [next] } : {}),
          onBatchAttempt: (event) => events.push(event),
        });
        return { ...(await timeOf(pending)), events, started: [...translator.starts, ...next.starts] };
      };

      const whole = await sweep(undefined, false, true);
      expect(codes(whole.result?.outcomes)).toEqual(expected);
      for (let deadline = 0; deadline <= whole.ms + 5; deadline += 1) {
        for (const deaf of [false, true]) {
          const { result, ms, events, started } = await sweep(at(deadline), deaf, true);
          const where = `deadline ${deadline}, ${deaf ? "deaf" : "listening"}`;
          const outcomes = result?.outcomes ?? [];
          expect(outcomes.length, where).toBe(texts.length);
          outcomes.forEach((outcome, index) => {
            if (outcome.status === "translated") expect(outcome.translation, where).toBe(expected[index]);
            else expect(outcome.codes.length, where).toBeGreaterThan(0);
          });
          expect(result?.translations.size, where).toBe(outcomes.filter(({ status }) => status === "translated").length);
          expect(
            started.every((startedAt) => startedAt < at(deadline)),
            where,
          ).toBe(true);
          expect(events.length, where).toBe(started.length);
          expect(
            outcomes.reduce((total, { attempts }) => total + attempts, 0),
            where,
          ).toBe(events.reduce((total, { segments }) => total + segments.length, 0));
          expect(
            [...(result?.usage?.values() ?? [])].reduce((total, { calls }) => total + calls, 0),
            where,
          ).toBe(events.length);
          expect(ms, where).toBeLessThanOrEqual(deadline);
          if (deadline > whole.ms) expect(codes(outcomes), where).toEqual(expected);
          if (deadline < whole.ms)
            expect(
              outcomes.some(({ status }) => status === "failed"),
              where,
            ).toBe(true);
        }
        // Without partial results the call either finishes everything or throws.
        const strict = await sweep(at(deadline), false, false);
        expect(strict.ms, `deadline ${deadline}`).toBeLessThanOrEqual(deadline);
        if (strict.error === undefined) expect(codes(strict.result?.outcomes), `deadline ${deadline}`).toEqual(expected);
        if (deadline < whole.ms) expect(strict.error, `deadline ${deadline}`).toBeInstanceOf(Error);
      }
    },
  );
});

describe("a deadline, a permanent error and a cancellation in the same millisecond", () => {
  type Event = "permanent" | "cancel" | "deadline";
  const permutations = (events: Event[]): Event[][] =>
    events.length < 2
      ? [events]
      : events.flatMap((first, i) => permutations(events.filter((_, j) => j !== i)).map((rest) => [first, ...rest]));

  // Timers of one millisecond run in the order they were made, so those made before the call precede its deadline's.
  it.each(
    permutations(["permanent", "cancel", "deadline"]).flatMap((order) =>
      [true, false].map((partialResults) => [order, partialResults] as const),
    ),
  )("settles by what came first: %j, partialResults %s", async (order, partialResults) => {
    const cancelled = new Error("cancelled");
    const permanent = new PermanentProviderError("401");
    const controller = new AbortController();
    const failures: Array<(error: unknown) => void> = [];
    const translator: Translator = {
      modelId: "test/gated",
      translate: (_system, _user, signal) =>
        new Promise((_resolve, reject) => {
          failures.push(reject);
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    };
    const happen = { permanent: () => failures[0]?.(permanent), cancel: () => controller.abort(cancelled), deadline: () => undefined };
    const split = order.indexOf("deadline");
    for (const event of order.slice(0, split)) setTimeout(happen[event], 50);
    const pending = runSegments(["One", "Two", "Three"], {
      translator,
      deadline: at(50),
      signal: controller.signal,
      concurrency: 3,
      partialResults,
    });
    for (const event of order.slice(split + 1)) setTimeout(happen[event], 50);
    const { result, error, ms } = await timeOf(pending);

    expect(ms).toBe(50);
    const [first] = order;
    if (first === "permanent") expect(error).toBe(permanent);
    else if (first === "cancel") expect(error).toBe(cancelled);
    else if (partialResults) expect(codes(result?.outcomes)).toEqual([[LATE], [LATE], [LATE]]);
    else expect(error).toHaveProperty("name", "DeadlineExceededError");
  });
});

describe.each(paths)("a deadline that cuts the second half of an output split on the %s path", (_path, run, checkCode) => {
  const texts = ["One", "Two {{n}}", "Three", "Four"];
  // The first half comes back in time but loses `{{n}}`; the second half is cut.
  const steps = (): Step[] => [{ error: outOfTokens }, loses(), { ms: 500 }];

  it("gives the half that failed its check no deadline code when its budget is spent", async () => {
    const { result } = await timeOf(run(texts, { translator: timed(steps()), oneBatch: true, deadline: at(100), maxRetries: 2 }));
    expect(codes(result?.outcomes)).toEqual(["PT:One", [checkCode], [LATE], [LATE]]);
    expect(result?.outcomes.map(({ attempts }) => attempts)).toEqual([2, 2, 2, 2]);
    expect([...(result?.translations.values() ?? [])]).toEqual(["PT:One"]);
  });

  it("adds the deadline code, and its reason, to a failed check that had a call left", async () => {
    const { result } = await timeOf(run(texts, { translator: timed(steps()), oneBatch: true, deadline: at(100), maxRetries: 3 }));
    expect(codes(result?.outcomes)).toEqual(["PT:One", [checkCode, LATE], [LATE], [LATE]]);
    const failed = result?.outcomes[1];
    const reasons = failed?.status === "failed" ? failed.reasons : [];
    expect(reasons[0]).toMatch(/^missing /);
    expect(reasons.at(-1)).toMatch(/deadline passed/);
    expect(new Set(reasons).size).toBe(reasons.length);
  });
});

describe("a deadline that cuts the second half of an output split in a catalog", () => {
  it.each([
    ["no call left", 2, ["PLACEHOLDER_MISMATCH"]],
    ["a call left", 3, ["PLACEHOLDER_MISMATCH", LATE]],
  ])("agrees between codes, reasons, token failures and outcomes with %s", async (_name, maxRetries, expectedCodes) => {
    const translator = timed([{ error: outOfTokens }, loses(), { ms: 500 }]);
    const entries = ["One", "Two {{n}}", "Three", "Four"].map((source, index) => ({ key: `k${index}`, source }));
    const { result } = await timeOf(translateCatalogEntries({ ...base, translator, entries, deadline: at(100), maxRetries }));
    expect([...(result?.translations ?? [])]).toEqual([["k0", "PT:One"]]);
    // As when the deadline cuts the resend of a whole batch, a message out of time is only in the outcomes.
    expect(result?.tokenFailures.map(({ key }) => key)).toEqual(expectedCodes.includes(LATE) ? [] : ["k1"]);
    const outcomes = [...(result?.outcomes ?? [])];
    expect(outcomes.map(([key, outcome]) => [key, outcome.status === "failed" ? outcome.codes : outcome.translation])).toEqual([
      ["k0", "PT:One"],
      ["k1", expectedCodes],
      ["k2", [LATE]],
      ["k3", [LATE]],
    ]);
    const reasons = (key: string) => {
      const outcome = result?.outcomes?.get(key);
      return outcome?.status === "failed" ? outcome.reasons : [];
    };
    expect(reasons("k1")).toHaveLength(expectedCodes.length);
    expect(reasons("k1")[0]).toMatch(/^missing /);
    expect(reasons("k1").at(-1) ?? "").toMatch(expectedCodes.includes(LATE) ? /deadline passed/ : /^missing /);
    expect(reasons("k2")).toEqual([expect.stringMatching(/deadline passed/)]);
    expect(result?.batchCount).toBe(1);
  });
});

describe.each(paths)("checks on replies that came in time on the %s path", (_path, run) => {
  const glossary: Glossary = {
    ...EMPTY_GLOSSARY,
    preferredTranslations: { Basket: "Cesto", edge: { translation: "bordure", warnOnly: true } },
  };
  const advisory: TranslationValidator = ({ translations }) =>
    translations.map(({ segment }) => ({ id: segment.id, severity: "advisory", message: "informal" }));

  it("fails a reply that missed a preferred translation, with both codes once its resend is cut", async () => {
    let basketCalls = 0;
    const translator = timed((texts) => (texts[0] === "Basket" && basketCalls++ > 0 ? { ms: 500 } : {}));
    const { result } = await timeOf(run(["Two", "Basket"], { translator, glossary, deadline: at(100), maxRetries: 2 }));
    expect(codes(result?.outcomes)).toEqual(["PT:Two", ["GLOSSARY_MISMATCH", LATE]]);
    expect([...(result?.translations.values() ?? [])]).toEqual(["PT:Two"]);
  });

  it("keeps a reply that only warned, with its warning, while another batch is cut", async () => {
    const translator = timed((texts) => (texts[0] === "Two" ? { ms: 500 } : {}));
    const { result } = await timeOf(run(["The edge", "Two"], { translator, glossary, deadline: at(100) }));
    expect(result?.outcomes).toMatchObject([
      { status: "translated", translation: "PT:The edge", warnings: [expect.stringContaining("bordure")] },
      { codes: [LATE] },
    ]);
  });

  it("keeps the findings on a translated outcome and on one a blocking finding failed", async () => {
    const translator = timed([{}, {}, { ms: 500 }]);
    const validator: TranslationValidator = ({ translations }) =>
      translations.map(({ segment }) =>
        segment.text === "Two"
          ? { id: segment.id, severity: "blocking", message: "too formal" }
          : { id: segment.id, severity: "advisory", message: "informal" },
      );
    const { result } = await timeOf(run(["One", "Two"], { translator, validator, deadline: at(100), maxRetries: 2 }));
    expect(result?.outcomes).toMatchObject([
      { status: "translated", translation: "PT:One", findings: [{ severity: "advisory", message: "informal" }] },
      { status: "failed", codes: ["BLOCKED_BY_VALIDATOR", LATE], findings: [{ severity: "blocking", message: "too formal" }] },
    ]);
  });

  it("never gives a cut batch the findings of another", async () => {
    const translator = timed((texts) => (texts[0] === "Two" ? { ms: 500 } : {}));
    const { result } = await timeOf(run(["One", "Two"], { translator, validator: advisory, deadline: at(100) }));
    expect(result?.outcomes[1]).not.toHaveProperty("findings");
  });
});

describe("a deadline on translateUiStringsForLocale", () => {
  it("fills only what passed its checks, and reports the rest by its own code", async () => {
    const sourceDict = { save: "Save", open: "Open {{n}}", close: "Close" };
    const localeDict = { save: "", open: "", close: "" };
    const { result } = await timeOf(
      translateUiStringsForLocale({
        ...base,
        sourceDict,
        localeDict,
        translator: timed([{}, loses(), { ms: 500 }]),
        deadline: at(100),
        maxSegmentsPerBatch: 1,
      }),
    );
    expect(result?.dict).toEqual({ save: "PT:Save", open: "", close: "" });
    expect(result?.filled).toEqual(["save"]);
    expect(result?.tokenFailures.map(({ key }) => key)).toEqual(["open"]);
    expect(codes([...(result?.outcomes?.values() ?? [])])).toEqual(["PT:Save", ["PLACEHOLDER_MISMATCH"], [LATE]]);
    expect(localeDict).toEqual({ save: "", open: "", close: "" });
  });
});

describe.each(paths)("a host that calls Core again from inside its own call on the %s path", (_path, run) => {
  /** A nested call whose deadline has passed, throwing as one without partial results does. */
  const nestedCall = (deadline: number) =>
    translateSegments({
      ...base,
      partialResults: false,
      segments: [{ id: "inner", text: "Inner" }],
      translator: timed([{ ms: 500 }]),
      deadline,
    });
  const caught = async (call: Promise<unknown>) =>
    call.then(
      () => undefined,
      (error: unknown) => error,
    );

  it.each([
    ["before", at(1_000)],
    ["after", at(100)],
  ])("throws the error of a validator's own nested call, also when it ends %s its deadline", async (_name, deadline) => {
    let inner: unknown;
    const validator: TranslationValidator = async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      inner = await caught(nestedCall(at(0)));
      throw inner;
    };
    const { error } = await timeOf(run(["One"], { translator: timed([]), validator, deadline, maxRetries: 2 }));
    expect(inner).toHaveProperty("name", "DeadlineExceededError");
    expect(error).toBe(inner);
  });

  it("ends at its own deadline when its provider's nested call shares it, ignoring that call's error", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const deadline = at(100);
    const translator: Translator = {
      modelId: "test/nested",
      translate: (_system, _user, _signal, _onResponse) => nestedCall(deadline).then(() => "unreachable"),
    };
    const { result, ms } = await timeOf(run(["One"], { translator, deadline, maxRetries: 2 }));
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off("unhandledRejection", unhandled);
    expect(ms).toBe(100);
    expect(result?.outcomes).toMatchObject([{ codes: [LATE], attempts: 1 }]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each([
    ["has time left", at(1_000)],
    ["has no deadline", undefined],
  ])("treats a provider's nested call that ran out of time as a provider error when it %s", async (_name, deadline) => {
    const translator: Translator = {
      modelId: "test/nested",
      translate: () => nestedCall(at(0)).then(() => "unreachable"),
    };
    const strict = await timeOf(run(["One"], { translator, deadline, partialResults: false }));
    expect(strict.error).toHaveProperty("name", "DeadlineExceededError");
    vi.setSystemTime(NOW);
    const partial = await timeOf(run(["One"], { translator, deadline, maxRetries: 2 }));
    expect(partial.result?.outcomes).toMatchObject([{ codes: ["PROVIDER_ERROR"], attempts: 3 }]);
    expect(partial.ms).toBeLessThan(1_000);
  });
});

describe.each(paths)("what a deadline leaves behind on the %s path", (_path, run) => {
  const cancelled = new Error("cancelled");
  const broken = new Error("validator broke");
  // Cancels as its call starts, then never answers.
  const cancelling = (controller: AbortController): Translator => ({
    modelId: "test/cancelling",
    translate: () => (controller.abort(cancelled), new Promise<string>(() => {})),
  });
  const endings: Array<[string, (controller: AbortController) => Parameters<Run>[1]]> = [
    ["a cut call", () => ({ translator: timed([{ ms: 500 }]), deadline: at(100) })],
    ["a cancellation", (controller) => ({ translator: cancelling(controller), deadline: at(60_000) })],
    ["a permanent error", () => ({ translator: timed([{ error: new PermanentProviderError("401") }]), deadline: at(60_000) })],
    ["a validator's error", () => ({ translator: timed([]), deadline: at(60_000), validator: () => Promise.reject(broken) })],
    [
      "a cut retry wait",
      () => ({ translator: timed([{ error: new Error("503") }]), deadline: at(100), maxRetries: 2, retryMinTimeoutMs: 1_000 }),
    ],
  ];

  it.each(endings)("no timer or listener after %s", async (_name, options) => {
    const controller = new AbortController();
    const pending = run(["One"], { ...options(controller), signal: controller.signal, concurrency: 2 }).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(150);
    await pending;
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
