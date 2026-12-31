import { AbortError as StopRetrying } from "p-retry";
import { describe, expect, it } from "vitest";

import { translateCatalogEntries, translateUiStringsForLocale } from "../src/catalog/translate.js";
import { DeadlineExceededError } from "../src/deadline.js";
import {
  CheckpointError,
  EMPTY_GLOSSARY,
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  ProviderTimeoutError,
  providerErrorInfo,
  translateSegments,
  type CheckpointOptions,
  type Segment,
  type TranslateSegmentsOptions,
  type TranslationCheckpoint,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { createAnthropicTranslator, createWorkersAIBindingTranslator, createWorkersAIHttpTranslator } from "../src/providers/index.js";
import { jsonResponse, markerReply, promptSegments, sseResponse } from "./fixtures/engine/fakes.js";

const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };
const PROVIDER_TEXT = "PROVIDER-WORDS";
const KEY = "sk-secret-key";

type Extra = CheckpointOptions & Pick<TranslateSegmentsOptions, "deadline" | "onBatchAttempt" | "partialResults" | "signal" | "validator">;
interface Result {
  translations?: Map<string, string>;
  dict?: Record<string, string>;
  filled?: string[];
  outcomes?: Map<string, TranslationOutcome> | undefined;
  usage?: Map<string, unknown> | undefined;
  batchCount: number;
}
type Run = (model: (modelId: string) => Translator, extra: Extra) => Promise<Result>;
interface Asked {
  n: number;
  modelId: string;
  segments: Array<{ id: string; text: string }>;
}

/** Fake providers that outlive a stopped translation: call `n` gets the same answer in whichever process makes it. */
function providers(answer: (asked: Asked) => string) {
  const sent: Array<{ modelId: string; systemPrompt: string; userPrompt: string }> = [];
  const model = (modelId: string): Translator => ({
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      sent.push({ modelId, systemPrompt, userPrompt });
      onResponse?.({ inputTokens: 10 * sent.length, outputTokens: sent.length });
      return answer({ n: sent.length, modelId, segments: promptSegments(userPrompt) });
    },
  });
  return { sent, model };
}

const good = ({ segments }: Asked) => markerReply(segments.map(({ id, text }) => [id, `PT:${text}`]));
const copy = (checkpoint: TranslationCheckpoint) => JSON.parse(JSON.stringify(checkpoint)) as TranslationCheckpoint;
const shown = ({ translations, dict, filled, outcomes, usage, batchCount }: Result) => ({
  translations,
  dict,
  filled,
  outcomes,
  usage,
  batchCount,
});
const described = (error: unknown) =>
  error instanceof Error ? { type: error.constructor.name, message: error.message, info: providerErrorInfo(error) } : error;

interface Stop {
  /** The checkpoint of this process to stop at, counted from 1. */
  at: number;
  /** Before a call: save the checkpoint as it is, so the call looks lost, instead of without `unanswered`. */
  save?: boolean;
}

/** One process: goes on from `from` until `stop`, or to its end. `last` is what the caller has saved. */
async function turn(run: Run, model: (modelId: string) => Translator, from?: TranslationCheckpoint, stop?: Stop, extra: Extra = {}) {
  const pause = new Error("paused");
  const seen: TranslationCheckpoint[] = [];
  let last = from;
  const onCheckpoint = (checkpoint: TranslationCheckpoint) => {
    seen.push(copy(checkpoint));
    const stopping = seen.length === stop?.at;
    last = copy(stopping && stop?.save !== true ? { ...checkpoint, unanswered: undefined } : checkpoint);
    if (stopping) throw pause;
  };
  try {
    const result = await run(model, { ...extra, onCheckpoint, ...(from === undefined ? {} : { continueFrom: from }) });
    return { paused: false, result, last, seen };
  } catch (error) {
    return { paused: error === pause, error: error === pause ? undefined : error, last, seen };
  }
}

function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

/** Good, wrong, blocked, incomplete, busy, exhausted, unavailable, permanent and odd answers, fixed by `seed` and `n`. */
const chaos =
  (seed: number) =>
  ({ n, modelId, segments }: Asked): string => {
    const next = random(seed * 7919 + n);
    const pick = next();
    const reply = (translate: (text: string) => string) => markerReply(segments.map(({ id, text }) => [id, translate(text)]));
    if (pick < 0.36) return reply((text) => `PT:${text}`);
    if (pick < 0.52) return reply((text) => (next() < 0.5 ? "texto simples" : `PT:${text}`));
    if (pick < 0.6) return reply((text) => (next() < 0.5 ? `PT:${text} FEIO` : `PT:${text}`));
    if (pick < 0.66) return segments.length > 1 ? markerReply([[segments[0]?.id ?? "", "PT:only one"]]) : "";
    if (pick < 0.74)
      throw Object.assign(new Error(`429 ${PROVIDER_TEXT}`), { providerError: { kind: "busy", status: 429, retryAfterMs: 9 } });
    if (pick < 0.83) throw new OutputExhaustedError({ modelId, maxTokens: 64 });
    if (pick < 0.87) throw new ModelUnavailableError(modelId);
    if (pick < 0.89) throw new PermanentProviderError(PROVIDER_TEXT, { cause: new ModelUnavailableError(modelId) });
    if (pick < 0.91) throw new PermanentProviderError(PROVIDER_TEXT);
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    if (pick < 0.93) throw PROVIDER_TEXT;
    if (pick < 0.95) throw Object.freeze(new Error(PROVIDER_TEXT));
    if (pick < 0.97) throw new TypeError("fetch failed");
    if (pick < 0.99) throw new ProviderTimeoutError(5000);
    return PROVIDER_TEXT;
  };

const ODD_IDS = ["__proto__", "constructor", "olá mundo ✓", "a b  c", "toString"];
const segments: Segment[] = [
  { id: ODD_IDS[0] ?? "", text: "Read <b>this</b> page now.", markup: "html" },
  { id: ODD_IDS[1] ?? "", text: "Open <b>the</b> door slowly.", markup: "html", context: "a door" },
  { id: ODD_IDS[2] ?? "", text: "Close <b>every</b> window \uD800 now.", markup: "html", headingPath: ["Guide", "Windows"] },
  { id: ODD_IDS[3] ?? "", text: "Ring <b>that</b> bell twice.\n> @@__proto__@@\nThen leave.", markup: "html" },
  { id: ODD_IDS[4] ?? "", text: "Save <b>the</b> file \uDC00 today.", markup: "html" },
];
const entries = ODD_IDS.map((key, index) => ({ key, source: `Hello {{name}}, item number ${index}` }));
const noUglyWords: TranslationValidator = ({ translations }) =>
  translations.flatMap(({ segment: { id }, translation }) =>
    translation.includes("FEIO") ? [{ id, severity: "blocking" as const, message: "say it nicely" }] : [],
  );

/** A random but repeatable translation: path, chain, limits, groups, validator and partial results. */
function randomSetup(seed: number) {
  const next = random(seed);
  const chance = (share: number) => next() < share;
  const catalog = chance(0.5);
  const chain = ["a", "b", "c"].slice(0, 1 + Math.floor(next() * 3));
  const maxRetries = Math.floor(next() * 7);
  const small = chance(0.5);
  const ceiling = chance(0.2) ? 420 : undefined;
  const validator = chance(0.5) ? noUglyWords : undefined;
  const partialResults = chance(0.75);
  const groups = chance(0.4) ? [segments.slice(0, 2), segments.slice(2, 3), segments.slice(3)] : undefined;
  const shared = {
    ...base,
    maxRetries,
    partialResults,
    ...(validator === undefined ? {} : { validator }),
    ...(ceiling === undefined ? {} : { maxPromptTokens: ceiling }),
    ...(chance(0.3) ? { documentContext: "A guide about doors.", callerInstructions: "Be brief." } : {}),
  };
  const run: Run = (model, extra) => {
    const translator = model("a");
    const fallbackTranslators = chain.slice(1).map(model);
    return catalog
      ? translateCatalogEntries({
          ...shared,
          entries,
          translator,
          fallbackTranslators,
          ...(small ? { maxSegmentsPerBatch: 2 } : {}),
          messageContext: { ["__proto__"]: "a greeting" },
          ...extra,
        })
      : translateSegments({
          ...shared,
          segments,
          translator,
          fallbackTranslators,
          ...(small ? { inputTokenBudget: 25 } : {}),
          ...(groups === undefined ? {} : { groups }),
          ...extra,
        });
  };
  const id = (segmentId: string) => (catalog ? (entries[Number(segmentId.split(":")[1])]?.key ?? "") : segmentId);
  return { run, chain, maxRetries, partialResults, validator, id };
}

const SEEDS = Array.from({ length: 600 }, (_value, index) => index + 1);

describe("random answers", () => {
  it("stopped many times in a row, gives the requests, result or error of one uninterrupted run", async () => {
    const reached = new Set<string>();
    for (const seed of SEEDS) {
      const { run } = randomSetup(seed);
      const whole = providers(chaos(seed));
      const expected = await turn(run, whole.model);
      for (const call of expected.seen.at(-1)?.calls ?? []) reached.add(call.failure?.type ?? "answered");
      for (const outcome of expected.result?.outcomes?.values() ?? [])
        if (outcome.status === "failed") for (const code of outcome.codes) reached.add(code);
      if (expected.error !== undefined) reached.add("threw");

      for (const schedule of [1, 2, 3]) {
        const next = random(seed * 31 + schedule);
        const world = providers(chaos(seed));
        const attempts: number[] = [];
        let last: TranslationCheckpoint | undefined;
        let ended: Awaited<ReturnType<typeof turn>> | undefined;
        for (let turns = 0; turns < 300 && ended === undefined; turns++) {
          // Schedule 1 stops after every answer; the others at random points, sometimes saving a call never made.
          const stop = schedule === 1 ? { at: 2 } : { at: 1 + Math.floor(next() * 4), save: next() < 0.3 };
          const step = await turn(run, world.model, last, stop, {
            countLostAnswer: false,
            onBatchAttempt: ({ attempt }) => void attempts.push(attempt),
          });
          last = step.last;
          if (!step.paused) ended = step;
        }
        const label = `seed ${seed}, schedule ${schedule}`;
        expect(world.sent, label).toEqual(whole.sent);
        expect(attempts, label).toHaveLength(whole.sent.length);
        if (expected.result === undefined) expect(described(ended?.error), label).toEqual(described(expected.error));
        else expect(shown(ended?.result as Result), label).toEqual(shown(expected.result));
        const calls = (ended?.seen.at(-1) ?? last)?.calls.filter(({ lost }) => lost !== "not-counted");
        expect(calls ?? [], label).toEqual(expected.seen.at(-1)?.calls ?? []);
      }
    }
    for (const kind of ["answered", "other", "output-exhausted", "incomplete-reply", "permanent", "threw"]) expect(reached).toContain(kind);
    for (const code of ["OUTPUT_TOO_LONG", "INCOMPLETE_REPLY", "PROVIDER_ERROR", "MARKUP_MISMATCH", "BLOCKED_BY_VALIDATOR"])
      expect(reached).toContain(code);
  }, 60_000);

  it("with answers lost over and over, keeps every batch's limit, place in the chain and accepted text", async () => {
    for (const seed of SEEDS) {
      const { run, chain, maxRetries, id } = randomSetup(seed);
      const allGood = providers(good);
      await run(allGood.model, {}).catch(() => undefined);
      const batches = allGood.sent.map(({ userPrompt }) => new Set(promptSegments(userPrompt).map((segment) => segment.id)));

      const world = providers(chaos(seed));
      const next = random(seed * 101);
      const answeredWell = new Set<string>();
      let last: TranslationCheckpoint | undefined;
      let done = false;
      for (let turns = 0; turns < 300 && !done; turns++) {
        const before = world.sent.length;
        const step = await turn(run, world.model, last, { at: 1 + Math.floor(next() * 3), save: next() < 0.5 });
        for (const call of world.sent.slice(before))
          for (const segment of promptSegments(call.userPrompt))
            expect(answeredWell, `seed ${seed}: accepted text sent again`).not.toContain(segment.id);
        last = step.last;
        for (const call of last?.calls ?? [])
          call.translations?.forEach((text, index) => {
            if (text.startsWith("PT:") && !text.includes("FEIO")) answeredWell.add(call.segmentIds[index] ?? "");
          });
        done = !step.paused;
      }
      expect(done, `seed ${seed}`).toBe(true);
      expect([...answeredWell].map(id).every((key) => ODD_IDS.includes(key))).toBe(true);

      for (const batch of batches) {
        const models = world.sent
          .filter(({ userPrompt }) => batch.has(promptSegments(userPrompt)[0]?.id ?? ""))
          .map(({ modelId }) => modelId);
        expect(models.length, `seed ${seed}: ${models.join()}`).toBeLessThanOrEqual(maxRetries + 1);
        expect(models, `seed ${seed}`).toEqual(models.toSorted());
        for (const model of chain.slice(0, -1))
          expect(models.filter((used) => used === model).length, `seed ${seed}: ${models.join()}`).toBeLessThanOrEqual(2);
      }
    }
  }, 60_000);

  it("continued from the last checkpoint, ends the same without asking the validator or the provider again", async () => {
    const blockAll: TranslationValidator = ({ translations }) =>
      translations.map(({ segment: { id } }) => ({ id, severity: "blocking" as const, message: "changed my mind" }));
    let judged = 0;
    for (const seed of SEEDS) {
      const { run, validator, partialResults } = randomSetup(seed);
      if (validator === undefined) continue;
      const expected = await turn(run, providers(chaos(seed)).model);
      const continueFrom = expected.seen.at(-1);
      judged += continueFrom?.findings.length ?? 0;
      const world = providers(good);
      const again = await turn((model, extra) => run(model, { ...extra, validator: blockAll }), world.model, continueFrom);
      const label = `seed ${seed}`;
      expect(world.sent, label).toEqual([]);
      expect(again.seen, label).toEqual([]);
      if (expected.result === undefined) expect(described(again.error), label).toEqual(described(expected.error));
      else expect(shown(again.result as Result), label).toEqual(shown(expected.result));
      if (expected.result === undefined || !partialResults) continue;
      const read = await run(world.model, { continueFrom, validator: blockAll, deadline: Date.now() - 1000 });
      expect(world.sent, label).toEqual([]);
      expect(read.translations, label).toEqual(expected.result.translations);
    }
    expect(judged).toBeGreaterThan(200);
  }, 60_000);

  it("after a passed deadline, returns exactly what was accepted at any checkpoint, without a call", async () => {
    for (const seed of SEEDS) {
      const { run, validator, id, partialResults } = randomSetup(seed);
      if (!partialResults) continue;
      const whole = providers(chaos(seed));
      const expected = await turn(run, whole.model);
      // A permanent error ends the translation; see the separate test for it.
      if (expected.result === undefined) continue;
      for (const [index, checkpoint] of expected.seen.entries()) {
        const accepted = new Set<string>();
        for (const call of checkpoint.calls)
          call.translations?.forEach((text, position) => {
            if (text.startsWith("PT:") && !(validator !== undefined && text.includes("FEIO")))
              accepted.add(id(call.segmentIds[position] ?? ""));
          });
        const world = providers(good);
        const result = await run(world.model, { continueFrom: checkpoint, deadline: Date.now() - 1000 });
        const label = `seed ${seed}, checkpoint ${index + 1}`;
        expect(world.sent, label).toEqual([]);
        expect([...(result.translations?.keys() ?? [])].toSorted(), label).toEqual([...accepted].toSorted());
        for (const [key, outcome] of result.outcomes ?? []) {
          if (accepted.has(key)) continue;
          if (outcome.status !== "failed") throw new Error(`${label}: ${key} translated`);
          if (!outcome.codes.includes("DEADLINE_EXCEEDED"))
            expect(outcome.codes, label).toEqual((expected.result.outcomes?.get(key) as { codes?: string[] }).codes);
        }
      }
    }
  }, 60_000);
});

const PLAIN: Segment[] = ["Read this page now.", "Open the door slowly.", "Close every window.", "Ring that bell twice."].map(
  (text, index) => ({ id: `s${index}`, text }),
);
const plain =
  (options: Partial<TranslateSegmentsOptions> = {}): Run =>
  (model, extra) =>
    translateSegments({ ...base, segments: PLAIN, translator: model("a"), partialResults: true, maxRetries: 2, ...options, ...extra });

describe("a save that fails or is slow", () => {
  const twoBatches = plain({ inputTokenBudget: 18 });

  it("that rejects ends the translation with its error, and nothing more is called", async () => {
    for (let failing = 1; failing <= 4; failing++) {
      const world = providers(good);
      const broken = new Error("disk full");
      let saves = 0;
      const run = twoBatches(world.model, {
        onCheckpoint: () => (++saves === failing ? Promise.reject(broken) : Promise.resolve()),
      });
      await expect(run).rejects.toBe(broken);
      expect(saves).toBe(failing);
      expect(world.sent).toHaveLength(Math.floor(failing / 2));
    }
  });

  it("that is slow never overlaps another, and no call goes out during it", async () => {
    let saving = false;
    let overlaps = 0;
    const world = providers(good);
    const model = (modelId: string): Translator => ({
      modelId,
      translate: (...args) => {
        if (saving) overlaps += 1;
        return world.model(modelId).translate(...args);
      },
    });
    await twoBatches(model, {
      onCheckpoint: async () => {
        if (saving) overlaps += 1;
        saving = true;
        await new Promise((resolve) => setTimeout(resolve, 5));
        saving = false;
      },
    });
    expect(overlaps).toBe(0);
    expect(world.sent).toHaveLength(2);
  });

  it("past the deadline, starts no call after it and doesn't leave one looking lost", async () => {
    const world = providers(good);
    const seen: TranslationCheckpoint[] = [];
    const result = await twoBatches(world.model, {
      deadline: Date.now() + 20,
      onCheckpoint: async (checkpoint) => {
        seen.push(copy(checkpoint));
        await new Promise((resolve) => setTimeout(resolve, 40));
      },
    });
    expect(world.sent).toEqual([]);
    expect(seen.at(-1)?.unanswered).toBeUndefined();
    expect([...(result.outcomes?.values() ?? [])].map((outcome) => outcome.status)).toEqual(Array(4).fill("failed"));
  });

  it("past the deadline after an answer, keeps that answer", async () => {
    const world = providers(good);
    const result = await twoBatches(world.model, {
      deadline: Date.now() + 30,
      onCheckpoint: async ({ unanswered }) => {
        if (unanswered === undefined) await new Promise((resolve) => setTimeout(resolve, 60));
      },
    });
    expect([...(result.translations?.keys() ?? [])]).toEqual(["s0", "s1"]);
    expect(world.sent).toHaveLength(1);
  });

  it("synchronous and past the deadline, starts no call after it", async () => {
    const deadline = Date.now() + 30;
    const startedLate: number[] = [];
    const model = (modelId: string): Translator => ({
      modelId,
      translate: (_system, userPrompt) => {
        if (Date.now() > deadline) startedLate.push(Date.now() - deadline);
        return Promise.resolve(good({ n: 1, modelId, segments: promptSegments(userPrompt) }));
      },
    });
    await plain()(model, {
      deadline,
      onCheckpoint: ({ unanswered }) => {
        // A synchronous store, such as SQLite, that takes too long.
        if (unanswered !== undefined) while (Date.now() <= deadline + 5);
      },
    });
    expect(startedLate).toEqual([]);
  });
});

describe("getting what is finished without another call", () => {
  const passed = () => ({ deadline: Date.now() - 1000, partialResults: true });

  it("returns the accepted segments when a later call failed for good", async () => {
    const run = plain({ inputTokenBudget: 18 });
    const world = providers(({ n, ...asked }) => {
      if (n === 2) throw new PermanentProviderError("401");
      return good({ n, ...asked });
    });
    const first = await turn(run, world.model);
    expect(first.error).toBeInstanceOf(PermanentProviderError);
    const result = await run(world.model, { continueFrom: first.last, ...passed() });
    expect(world.sent).toHaveLength(2);
    expect([...(result.translations?.keys() ?? [])]).toEqual(["s0", "s1"]);
  });

  it("returns the accepted messages of a catalog that ran without partialResults", async () => {
    const run: Run = (model, extra) =>
      translateCatalogEntries({ ...base, entries, translator: model("a"), maxSegmentsPerBatch: 2, ...extra });
    const world = providers(good);
    const first = await turn(run, world.model, undefined, { at: 2 });
    const result = await run(world.model, { continueFrom: first.last, ...passed() });
    expect(world.sent).toHaveLength(1);
    expect([...(result.translations?.keys() ?? [])]).toEqual(ODD_IDS.slice(0, 2));
  });
});

const PATHS: Array<[string, (options?: { maxRetries?: number }) => Run]> = [
  ["document", plain],
  [
    "catalog",
    (options = {}) =>
      (model, extra) =>
        translateCatalogEntries({ ...base, entries, translator: model("a"), partialResults: true, maxRetries: 2, ...options, ...extra }),
  ],
];

describe.each(PATHS)("edge cases: %s", (_path, path) => {
  it("fails a lost call as out of time when the deadline has passed, also when it was the last one allowed", async () => {
    const world = providers(good);
    const run = path({ maxRetries: 0 });
    const { last } = await turn(run, world.model, undefined, { at: 1, save: true });
    expect(last?.unanswered).toBeDefined();
    for (const countLostAnswer of [true, false]) {
      const { outcomes } = await run(world.model, { continueFrom: last, countLostAnswer, deadline: Date.now() - 1000 });
      expect(outcomes?.size).toBeGreaterThan(0);
      for (const outcome of outcomes?.values() ?? []) expect(outcome).toMatchObject({ status: "failed", codes: ["DEADLINE_EXCEEDED"] });
    }
    expect(world.sent).toEqual([]);
  });

  it("keeps the provider's response info on the error, live and continued", async () => {
    for (const thrown of [new TypeError("bad header"), new Error("down"), new PermanentProviderError("401")]) {
      const run: Run = (model, extra) => path({ maxRetries: 0 })(model, { ...extra, partialResults: false });
      const answer = () => {
        throw thrown;
      };
      const infoOf = (error: unknown) => (error as { providerResponse?: unknown }).providerResponse;
      const live = await turn(run, providers(answer).model);
      const continued = await turn(run, providers(good).model, live.last);
      expect(infoOf(live.error)).toEqual({ inputTokens: 10, outputTokens: 1 });
      expect(infoOf(continued.error)).toEqual(infoOf(live.error));
      const plainError: unknown = await run(providers(answer).model, {}).catch((error: unknown) => error);
      expect(infoOf(plainError)).toEqual(infoOf(live.error));
    }
  });

  it("throws the failure itself, with its response info, when the deadline passes while that failure is saved", async () => {
    const world = providers(() => {
      throw new TypeError("bad header");
    });
    let saves = 0;
    const error: unknown = await path({ maxRetries: 0 })(world.model, {
      partialResults: false,
      deadline: Date.now() + 40,
      onCheckpoint: async () => {
        saves += 1;
        if (saves === 2) await new Promise((resolve) => setTimeout(resolve, 80));
      },
    }).catch((thrown: unknown) => thrown);
    expect(described(error)).toMatchObject({ type: "Error", message: "[polystella] the provider call failed" });
    expect((error as { providerResponse?: unknown }).providerResponse).toEqual({ inputTokens: 10, outputTokens: 1 });
  });

  it("throws an error from before the first call as it is", async () => {
    const world = providers(good);
    const { last } = await turn(path(), world.model, undefined, { at: 2 });
    await expect(path()(world.model, { continueFrom: last, deadline: Number.NaN })).rejects.toThrow("deadline must be a time");
    expect(world.sent).toHaveLength(1);
  });

  it("throws what a save threw after the last answer, also an error Core knows", async () => {
    for (const thrown of [new DeadlineExceededError(), new PermanentProviderError("mine"), new StopRetrying("mine"), undefined]) {
      const world = providers(good);
      const run = path()(world.model, {
        deadline: Date.now() + 60_000,
        onCheckpoint: ({ unanswered }) => (unanswered === undefined ? Promise.reject(thrown) : undefined),
      });
      await expect(run).rejects.toBe(thrown);
      expect(world.sent).toHaveLength(1);
    }
  });

  it("refuses a lost call at the end that no request leads to", async () => {
    const world = providers(good);
    const { last } = await turn(path(), world.model);
    if (last === undefined) throw new Error("no checkpoint");
    const continueFrom = { ...last, unanswered: { modelId: "a", segmentIds: ["z"] } };
    for (const countLostAnswer of [true, false])
      await expect(path()(world.model, { continueFrom, countLostAnswer })).rejects.toBeInstanceOf(CheckpointError);
    expect(world.sent).toHaveLength(1);
  });

  it("throws a validator's own error, also with a lost call or saved answers left", async () => {
    const broken = new Error("validation unavailable");
    const throwing: TranslationValidator = () => {
      throw broken;
    };
    const wrongFinding: TranslationValidator = () => [{ id: "unknown", severity: "blocking", message: "no" }];
    const oneWrong = ({ n, segments: asked }: Asked) =>
      markerReply(asked.map(({ id, text }, index) => [id, n === 1 && index === 0 ? text.replace("{{name}}", "") : `PT:${text}`]));
    const world = providers(oneWrong);
    const whole = await turn(path(), world.model);
    const calls = world.sent.length;
    expect(calls).toBe(2);
    for (const checkpoint of whole.seen.slice(1))
      for (const countLostAnswer of [true, false]) {
        // Without its verdicts, so the validator is asked while calls are left.
        const again = { continueFrom: { ...checkpoint, findings: [] }, countLostAnswer };
        await expect(path()(world.model, { ...again, validator: throwing })).rejects.toBe(broken);
        await expect(path()(world.model, { ...again, validator: wrongFinding })).rejects.toThrow("which it was not given");
      }
    expect(world.sent).toHaveLength(calls);
  });

  it("throws the same error as without checkpoints when a validator is cancelled and then throws", async () => {
    for (const deadline of [undefined, 40]) {
      const errorOf = async (extra: Parameters<Run>[1]): Promise<unknown> => {
        const controller = new AbortController();
        const validator: TranslationValidator = async () => {
          if (deadline !== undefined) await new Promise((resolve) => setTimeout(resolve, 80));
          controller.abort("cancelled");
          throw new Error("broken");
        };
        const until = deadline === undefined ? {} : { deadline: Date.now() + deadline };
        return path()(providers(good).model, { ...extra, ...until, signal: controller.signal, validator }).then(
          () => "no error",
          (error: unknown) => (error instanceof Error ? error.message : error),
        );
      };
      const expected = await errorOf({});
      expect(expected).not.toBe("no error");
      expect(await errorOf({ onCheckpoint: () => undefined })).toBe(expected);
    }
  });

  it("keeps a translator's own choice not to retry", async () => {
    for (const inner of [new PermanentProviderError("401"), new StopRetrying(new PermanentProviderError("401")), new Error("no use")]) {
      const answer = ({ n, ...asked }: Asked) => {
        if (n === 1) throw new StopRetrying(inner);
        return good({ n, ...asked });
      };
      const plainWorld = providers(answer);
      const expected: unknown = await path()(plainWorld.model, {}).catch((error: unknown) => error);
      const world = providers(answer);
      const first = await turn(path(), world.model, undefined, { at: 2 });
      const second = await turn(path(), world.model, first.last);
      expect(world.sent).toEqual(plainWorld.sent);
      if (expected instanceof Error) expect(described(second.error)).toMatchObject({ type: expected.constructor.name });
      else expect(second.result?.translations).toEqual((expected as Result).translations);
    }
  });

  it("tells no limit on calls from an unlimited one", async () => {
    const world = providers(() => {
      throw new Error("down");
    });
    const run: Run = (model, extra) => path({ maxRetries: Infinity })(model, extra);
    const unlimited = await turn(run, world.model, undefined, { at: 2 });
    const unset = path({ maxRetries: undefined } as unknown as { maxRetries?: number });
    await expect(unset(world.model, { continueFrom: unlimited.last })).rejects.toBeInstanceOf(CheckpointError);
    expect(world.sent).toHaveLength(1);
  });

  it("refuses a lost call to another request, also when it doesn't count", async () => {
    const world = providers(good);
    const { last } = await turn(path(), world.model, undefined, { at: 1, save: true });
    if (last?.unanswered === undefined) throw new Error("no lost call");
    for (const countLostAnswer of [true, false])
      for (const wrong of [{ modelId: "z" }, { segmentIds: ["z"] }]) {
        const continueFrom = { ...last, unanswered: { ...last.unanswered, ...wrong } };
        await expect(path()(world.model, { continueFrom, countLostAnswer })).rejects.toBeInstanceOf(CheckpointError);
      }
    expect(world.sent).toEqual([]);
  });

  it("isn't changed by a caller that edits a checkpoint it got", async () => {
    const world = providers(good);
    const seen: TranslationCheckpoint[] = [];
    await path()(world.model, {
      onCheckpoint: (checkpoint) => {
        seen.push(copy(checkpoint));
        checkpoint.unanswered?.segmentIds.reverse();
        for (const call of checkpoint.calls) call.segmentIds.length = 0;
      },
    });
    const result = await path()(world.model, { continueFrom: seen.at(-1) });
    expect(world.sent).toHaveLength(1);
    expect(result.translations?.size).toBe(seen.at(-1)?.calls[0]?.segmentIds.length);
  });

  it("throws a saved permanent error again while there is time, without a call", async () => {
    const world = providers(() => {
      throw new PermanentProviderError("401");
    });
    const { last } = await turn(path(), world.model);
    await expect(path()(world.model, { continueFrom: last })).rejects.toBeInstanceOf(PermanentProviderError);
    expect(world.sent).toHaveLength(1);
  });
});

describe("a validator that comes, goes or is cut short", () => {
  /** Call 1 leaves the first text wrong, and call 2 corrects it. */
  const oneWrong = ({ n, segments: asked }: Asked) =>
    markerReply(asked.map(({ id, text }, index) => [id, n === 1 && index === 0 ? text.replace("{{name}}", "") : `PT:${text}`]));

  it.each(PATHS)("left out, keeps the verdicts it gave: %s", async (_path, path) => {
    const advice: TranslationValidator = ({ translations }) =>
      translations.map(({ segment: { id } }) => ({ id, severity: "advisory" as const, message: "a bit long" }));
    const whole = providers(oneWrong);
    const { result: expected, seen } = await turn((model, extra) => path()(model, { ...extra, validator: advice }), whole.model);
    expect(whole.sent).toHaveLength(2);
    expect(seen).toHaveLength(5);
    const beforeCall2 = { ...seen[2], unanswered: undefined } as TranslationCheckpoint;
    const world = providers(good);
    const { result } = await turn(path(), world.model, beforeCall2);
    expect(world.sent).toEqual(whole.sent.slice(1));
    expect(result?.translations).toEqual(expected?.translations);
    const advised = [...(result?.outcomes?.values() ?? [])].filter(({ findings }) => findings !== undefined);
    expect(advised).toHaveLength((result?.outcomes?.size ?? 0) - 1);
    const last = await turn(path(), world.model, seen.at(-1));
    expect(last.result?.outcomes).toEqual(expected?.outcomes);
  });

  it.each(PATHS)("added, judges only the answers still to come: %s", async (_path, path) => {
    const { seen } = await turn(path(), providers(oneWrong).model);
    const beforeCall2 = { ...seen[2], unanswered: undefined } as TranslationCheckpoint;
    const judged: string[] = [];
    const recording: TranslationValidator = ({ translations }) => {
      judged.push(...translations.map(({ segment: { id } }) => id));
      return [];
    };
    const world = providers(good);
    const { result } = await turn((model, extra) => path()(model, { ...extra, validator: recording }), world.model, beforeCall2);
    expect(world.sent).toHaveLength(1);
    expect(judged).toHaveLength(1);
    expect(result?.translations?.size).toBe(result?.outcomes?.size);
  });

  it.each(PATHS)("ends as cancelled when the caller cancels during the last save: %s", async (_path, path) => {
    const controller = new AbortController();
    const cancelled = new Error("cancelled");
    let saves = 0;
    let last: TranslationCheckpoint | undefined;
    const run = path()(providers(good).model, {
      validator: () => [],
      signal: controller.signal,
      onCheckpoint: (checkpoint) => {
        last = copy(checkpoint);
        saves += 1;
        if (saves === 3) controller.abort(cancelled);
      },
    });
    await expect(run).rejects.toBe(cancelled);
    expect(saves).toBe(3);
    const world = providers(good);
    const { result, error } = await turn(path(), world.model, last);
    expect(error).toBeUndefined();
    expect(world.sent).toEqual([]);
    expect(result?.translations?.size).toBe(last?.calls[0]?.segmentIds.length);
  });

  it("ends as cancelled during the last save of a translation that failed, and fails the same when continued", async () => {
    const run = plain({
      partialResults: false,
      maxRetries: 0,
      validator: ({ translations }) => translations.map(({ segment: { id } }) => ({ id, severity: "blocking", message: "no" })),
    });
    const expected = await turn(run, providers(good).model);
    expect(expected.seen).toHaveLength(3);
    expect(described(expected.error)).toMatchObject({ message: expect.stringContaining("validator blocked") as unknown });
    const controller = new AbortController();
    const cancelled = new Error("cancelled");
    let saves = 0;
    const onCheckpoint = () => {
      saves += 1;
      if (saves === 3) controller.abort(cancelled);
    };
    await expect(run(providers(good).model, { signal: controller.signal, onCheckpoint })).rejects.toBe(cancelled);
    const world = providers(good);
    const again = await turn(run, world.model, expected.seen.at(-1));
    expect(world.sent).toEqual([]);
    expect(described(again.error)).toEqual(described(expected.error));
  });

  it("judges the rest later when the deadline cut a document between two batches", async () => {
    const judged: string[] = [];
    const recording: TranslationValidator = ({ translations }) => {
      judged.push(...translations.map(({ segment: { id } }) => id));
      return [];
    };
    const run = plain({ validator: recording, inputTokenBudget: 25 });
    const world = providers(good);
    const slow = (modelId: string): Translator => ({
      modelId,
      translate: (...args) =>
        world.sent.length === 0
          ? world.model(modelId).translate(...args)
          : new Promise((resolve) => setTimeout(() => resolve("late"), 200)),
    });
    const first = await turn(run, slow, undefined, undefined, { deadline: Date.now() + 60 });
    const early = judged.splice(0);
    expect(early.length).toBeGreaterThan(0);
    expect(early.length).toBeLessThan(PLAIN.length);
    expect(first.last?.findings).toEqual([]);
    const { result } = await turn(run, world.model, first.last, undefined, { countLostAnswer: false });
    expect(judged.toSorted()).toEqual(PLAIN.map(({ id }) => id));
    expect(result?.translations?.size).toBe(PLAIN.length);
  });
});

describe("a validator", () => {
  /** Blocks the second text the first time only, as a judge that isn't deterministic can. */
  const moody = (judged: string[]): TranslationValidator => {
    let blocked = false;
    return ({ translations }) =>
      translations.flatMap(({ segment: { id }, translation }) => {
        judged.push(`${id} ${translation}`);
        if (blocked || (id !== "s1" && id !== "constructor")) return [];
        blocked = true;
        return [{ id, severity: "blocking" as const, message: "say it nicely" }];
      });
  };

  it.each<[string, (validator: TranslationValidator) => Run]>([
    ["document", (validator) => plain({ validator })],
    [
      "catalog",
      (validator) => (model, extra) =>
        translateCatalogEntries({ ...base, entries, translator: model("a"), maxRetries: 2, validator, ...extra }),
    ],
  ])("never judges an answer twice when stopped before a resend as the docs say: %s", async (_path, path) => {
    const judgedWhole: string[] = [];
    const whole = providers(good);
    const expected = await turn(path(moody(judgedWhole)), whole.model);
    expect(whole.sent).toHaveLength(2);

    const judged: string[] = [];
    const run = path(moody(judged));
    const world = providers(good);
    // Checkpoint 3 is the one before the resend.
    const first = await turn(run, world.model, undefined, { at: 3 });
    const second = await turn(run, world.model, first.last);
    expect(judged).toEqual(judgedWhole);
    expect(world.sent).toEqual(whole.sent);
    expect(second.result?.outcomes).toEqual(expected.result?.outcomes);
  });
});

describe("other ways in", () => {
  it("continues UI strings, keeping the filled dictionary", async () => {
    const sourceDict = Object.fromEntries(entries.slice(1).map(({ key, source }) => [key, source]));
    const run: Run = (model, extra) =>
      translateUiStringsForLocale({
        ...base,
        sourceDict,
        localeDict: { constructor: "Já feito {{name}}" },
        translator: model("a"),
        maxSegmentsPerBatch: 2,
        ...extra,
      });
    const whole = providers(good);
    const expected = await turn(run, whole.model);
    expect(expected.result?.filled).toHaveLength(3);
    for (let at = 1; at <= expected.seen.length; at++) {
      const world = providers(good);
      const first = await turn(run, world.model, undefined, { at });
      expect(first.paused).toBe(true);
      const second = await turn(run, world.model, first.last);
      expect(world.sent).toEqual(whole.sent);
      expect(shown(second.result as Result)).toEqual(shown(expected.result as Result));
    }
  });

  it("goes on from one checkpoint twice at once, and leaves it as it was", async () => {
    const run = plain({ inputTokenBudget: 18, validator: () => [] });
    const { last } = await turn(run, providers(good).model, undefined, { at: 2 });
    if (last === undefined) throw new Error("nothing saved");
    const before = JSON.stringify(last);
    const worlds = [providers(good), providers(good)];
    const results = await Promise.all(worlds.map((world) => run(world.model, { continueFrom: last, onCheckpoint: () => undefined })));
    expect(results[0]?.translations).toEqual(results[1]?.translations);
    expect(worlds[0]?.sent).toEqual(worlds[1]?.sent);
    expect(JSON.stringify(last)).toBe(before);
  });

  it("isn't changed by a caller that empties the lists of a checkpoint it got", async () => {
    const run = plain({ inputTokenBudget: 18 });
    const seen: TranslationCheckpoint[] = [];
    const result = await run(providers(good).model, {
      onCheckpoint: (checkpoint) => {
        seen.push(copy(checkpoint));
        checkpoint.calls.length = 0;
        checkpoint.findings.length = 0;
        checkpoint.unanswered = undefined;
      },
    });
    expect(seen.at(-1)?.calls).toHaveLength(2);
    expect(result.translations?.size).toBe(4);
  });

  it("refuses concurrency above 1 also with only continueFrom", async () => {
    const run = plain({ inputTokenBudget: 18 });
    const { last } = await turn(run, providers(good).model, undefined, { at: 2 });
    const world = providers(good);
    await expect(plain({ inputTokenBudget: 18, concurrency: 2 })(world.model, { continueFrom: last })).rejects.toThrow("concurrency");
    expect(world.sent).toEqual([]);
  });
});

describe("the built-in providers", () => {
  const SECRET = "SECRET-PROVIDER-WORDS";
  const TOKEN = "cf-secret-token";
  const echo = (body: unknown) => `${SECRET} ${JSON.stringify(body)}`;

  /** Call `n` of any provider fails in its own way; later ones answer. */
  function world() {
    const requests: string[] = [];
    let n = 0;
    const take = (body: string) => {
      requests.push(body);
      return ++n;
    };
    const userPrompt = (body: string) => (JSON.parse(body) as { messages: Array<{ content: string }> }).messages.at(-1)?.content ?? "";
    const answer = (prompt: string) => good({ n, modelId: "", segments: promptSegments(prompt) });

    const anthropic = createAnthropicTranslator({
      apiKey: KEY,
      modelId: "claude-test",
      maxTokens: 100,
      fetchImpl: async (_input, init) => {
        const body = String(init?.body);
        const call = take(body);
        if (call === 1)
          return jsonResponse(
            { error: { type: "rate_limit_error", message: echo(body) } },
            { status: 429, headers: { "retry-after": "2" } },
          );
        if (call === 2) return jsonResponse({ unexpected: echo(body) });
        return jsonResponse({ content: [{ type: "text", text: answer(userPrompt(body)) }] });
      },
    });
    const http = createWorkersAIHttpTranslator({
      accountId: "account",
      apiToken: TOKEN,
      modelId: "@cf/meta/test",
      maxTokens: 100,
      fetchImpl: async (_input, init) => {
        const body = String(init?.body);
        const call = take(body);
        if (call === 3) return jsonResponse({ success: false, errors: [{ code: 3036, message: echo(body) }] });
        if (call === 4) return jsonResponse({ result: { odd: echo(body) } });
        return jsonResponse({ result: { response: answer(userPrompt(body)) } });
      },
    });
    const binding = createWorkersAIBindingTranslator({
      modelId: "@cf/deepseek-ai/deepseek-v-test",
      maxTokens: 100,
      run: async (_modelId, input) => {
        const body = JSON.stringify(input);
        const call = take(body);
        if (call === 5) return sseResponse([`data: ${JSON.stringify({ errors: [{ code: 3007, message: echo(body) }] })}\n\n`]).body;
        if (call === 6) return { choices: [{ finish_reason: "length", message: { content: echo(body) } }] };
        if (call === 7) throw new Error(`3008: ${echo(body)}`);
        return { response: answer(userPrompt(body)) };
      },
    });
    return { requests, chain: [anthropic, http, binding] as const };
  }

  const run = (chain: ReturnType<typeof world>["chain"]): Run => {
    const [translator, ...fallbackTranslators] = chain;
    return (_model, extra) =>
      translateSegments({
        ...base,
        context: "An internal project.",
        segments: PLAIN,
        translator,
        fallbackTranslators,
        partialResults: true,
        maxRetries: 9,
        ...extra,
      });
  };

  it("put no key, prompt or provider text in a checkpoint, and continue the same from each one", async () => {
    const whole = world();
    const expected = await turn(run(whole.chain), providers(good).model);
    expect(expected.seen.at(-1)?.calls.map(({ failure }) => failure?.type)).toEqual([
      "other",
      "incomplete-reply",
      "other",
      "incomplete-reply",
      "other",
      "output-exhausted",
      "other",
      undefined,
      undefined,
    ]);
    const saved = JSON.stringify(expected.seen);
    for (const secret of [SECRET, KEY, TOKEN, "An internal project", "marker line"]) expect(saved).not.toContain(secret);

    for (let at = 1; at <= expected.seen.length; at++) {
      const resumed = world();
      const first = await turn(run(resumed.chain), providers(good).model, undefined, { at });
      const second = await turn(run(resumed.chain), providers(good).model, first.last);
      expect(resumed.requests, `stop ${at}`).toEqual(whole.requests);
      expect(shown(second.result as Result), `stop ${at}`).toEqual(shown(expected.result as Result));
    }
  });
});
