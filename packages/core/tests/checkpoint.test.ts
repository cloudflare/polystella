import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { translateCatalogEntries, type TranslateCatalogEntriesOptions } from "../src/catalog/translate.js";
import {
  CheckpointError,
  EMPTY_GLOSSARY,
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  ProviderTimeoutError,
  translateSegments,
  type CheckpointOptions,
  type Segment,
  type TranslateSegmentsOptions,
  type TranslationCheckpoint,
  type TranslationFinding,
  type TranslationOutcome,
  type TranslationValidator,
  type Translator,
} from "../src/index.js";
import { markerReply, promptSegments } from "./fixtures/engine/fakes.js";

const KEY = "sk-secret-key";
const PROVIDER_TEXT = "PROVIDER-WORDS";
const base = { glossary: EMPTY_GLOSSARY, sourceLocale: "en", targetLocale: "pt-PT" };

interface Sent {
  modelId: string;
  systemPrompt: string;
  userPrompt: string;
}
interface Asked {
  /** Position of this call among all calls made, also by earlier processes. */
  n: number;
  modelId: string;
  segments: Array<{ id: string; text: string }>;
}
type Answer = (asked: Asked) => string;

/** Fake providers that outlive a stopped translation, so call `n` gets the same answer in whichever process makes it. */
function providers(answer: Answer) {
  const sent: Sent[] = [];
  const model = (modelId: string): Translator => ({
    modelId,
    async translate(systemPrompt, userPrompt, signal, onResponse) {
      signal?.throwIfAborted();
      sent.push({ modelId, systemPrompt, userPrompt });
      onResponse?.({ inputTokens: 10 * sent.length, outputTokens: sent.length, finishReason: "stop" });
      return answer({ n: sent.length, modelId, segments: promptSegments(userPrompt) });
    },
  });
  return { sent, model };
}

type Result = {
  translations: Map<string, string>;
  outcomes?: Map<string, TranslationOutcome> | undefined;
  usage?: Map<string, unknown> | undefined;
  batchCount: number;
};
type Extra = CheckpointOptions & Pick<TranslateSegmentsOptions, "signal" | "deadline" | "onBatchAttempt" | "onRetry" | "retryMinTimeoutMs">;
interface Scenario {
  answer: Answer;
  run: (model: (modelId: string) => Translator, extra: Extra) => Promise<Result>;
}

const PT = (text: string) => `PT:${text}`;
const good = ({ segments }: Asked) => markerReply(segments.map(({ id, text }) => [id, PT(text)]));
/** Answers with the segments `broken` names wrong: without their markup, or for a catalog without their placeholder. */
const breaking =
  (broken: (asked: Asked, id: string) => boolean): Answer =>
  (asked) =>
    markerReply(asked.segments.map(({ id, text }) => [id, broken(asked, id) ? "texto simples" : PT(text)]));
const failing = (failures: Record<number, () => unknown>, otherwise: Answer): Answer => {
  return (asked) => {
    const failure = failures[asked.n];
    if (failure !== undefined) throw failure();
    return otherwise(asked);
  };
};
const busy = () =>
  Object.assign(new Error(`429 ${PROVIDER_TEXT} ${KEY}`), { providerError: { kind: "busy", status: 429, retryAfterMs: 5 } });
const exhausted = () => new OutputExhaustedError({ modelId: "a", maxTokens: 512 });

const TEXTS = ["Read <b>this</b> page now.", "Open <b>the</b> door slowly.", "Close <b>every</b> window.", "Ring <b>that</b> bell twice."];
const segments: Segment[] = TEXTS.map((text, index) => ({ id: `s${index}`, text, markup: "html" }));
const entries = TEXTS.map((_text, index) => ({ key: `key.${index}`, source: `Hello {{name}}, item number ${index}` }));

const documents =
  (options: Partial<TranslateSegmentsOptions>, chain = ["a"]): Scenario["run"] =>
  (model, extra) =>
    translateSegments({
      ...base,
      segments,
      translator: model(chain[0] ?? "a"),
      fallbackTranslators: chain.slice(1).map(model),
      partialResults: true,
      maxRetries: 2,
      ...options,
      ...extra,
    });
const catalog =
  (options: Partial<TranslateCatalogEntriesOptions>, chain = ["a"]): Scenario["run"] =>
  (model, extra) =>
    translateCatalogEntries({
      ...base,
      entries,
      translator: model(chain[0] ?? "a"),
      fallbackTranslators: chain.slice(1).map(model),
      partialResults: true,
      maxRetries: 2,
      ...options,
      ...extra,
    });

const TWO_PER_BATCH = { maxSegmentsPerBatch: 2 };
const firstTry = ({ n }: Asked) => n <= 2;
/** Blocks each text once: a second opinion on the same answer would accept it. */
const moodyValidator = (): TranslationValidator => {
  const seen = new Set<string>();
  return ({ translations }) =>
    translations.flatMap(({ segment: { id } }): TranslationFinding[] => {
      if (seen.has(id)) return [{ id, severity: "advisory", message: "fine now", rule: "mood" }];
      seen.add(id);
      return id.endsWith("1") ? [{ id, severity: "blocking", message: "say it nicely" }] : [];
    });
};

const scenarios: Array<[string, Scenario]> = (
  [
    ["corrections", breaking((asked, id) => firstTry(asked) && /[13]$/.test(id)), {}, ["a"]],
    ["corrections that never work", breaking((_asked, id) => id.endsWith("2")), {}, ["a"]],
    [
      "a split for output length",
      failing(
        { 1: exhausted, 3: exhausted },
        breaking(({ n }) => n === 2),
      ),
      { maxRetries: 6 },
      ["a"],
    ],
    ["a split that spends the calls", failing({ 1: exhausted, 2: exhausted, 3: exhausted }, good), {}, ["a"]],
    ["a fallback chain", breaking(({ modelId }) => modelId !== "c"), { maxRetries: 4 }, ["a", "b", "c"]],
    [
      "an unavailable model",
      failing(
        { 1: () => new PermanentProviderError("no", { cause: new ModelUnavailableError("a") }), 2: () => new ModelUnavailableError("b") },
        good,
      ),
      { maxRetries: 3 },
      ["a", "b", "c"],
    ],
    [
      "busy answers",
      failing(
        { 1: busy, 2: busy, 4: busy },
        breaking(({ n }) => n === 3),
      ),
      { maxRetries: 4 },
      ["a", "b"],
    ],
    ["a provider that never answers", failing({ 1: busy, 2: () => new ProviderTimeoutError(5000), 3: busy }, good), {}, ["a"]],
    [
      "unusable replies",
      failing({ 2: () => PROVIDER_TEXT }, ({ n, ...asked }) => (n % 2 === 1 ? `no markers ${PROVIDER_TEXT}` : good({ n, ...asked }))),
      {},
      ["a"],
    ],
    [
      "a broken translator",
      failing({ 1: () => new TypeError(`bad header ${KEY}`), 3: () => new TypeError("fetch failed") }, good),
      {},
      ["a"],
    ],
  ] satisfies Array<[string, Answer, { maxRetries?: number }, string[]]>
).flatMap(([name, answer, options, chain]): Array<[string, Scenario]> => [
  [`document, one batch: ${name}`, { answer, run: documents(options, chain) }],
  [`document, several batches: ${name}`, { answer, run: documents({ ...options, inputTokenBudget: 25 }, chain) }],
  [`document, split for prompt size: ${name}`, { answer, run: documents({ ...options, maxPromptTokens: 325 }, chain) }],
  [`document, resend split for prompt size: ${name}`, { answer, run: documents({ ...options, maxPromptTokens: 375 }, chain) }],
  [`catalog, one batch: ${name}`, { answer, run: catalog(options, chain) }],
  [`catalog, several batches: ${name}`, { answer, run: catalog({ ...options, ...TWO_PER_BATCH }, chain) }],
  [`catalog, split for prompt size: ${name}`, { answer, run: catalog({ ...options, maxPromptTokens: 375 }, chain) }],
]);

const saved = (checkpoint: TranslationCheckpoint): TranslationCheckpoint => JSON.parse(JSON.stringify(checkpoint)) as TranslationCheckpoint;
const STOP = new Error("stop here");

/** One process: goes on from `from` and stops at its checkpoint number `stopAt`, or runs to the end. */
async function process(
  { run }: Pick<Scenario, "run">,
  model: (modelId: string) => Translator,
  from: TranslationCheckpoint | undefined,
  stopAt: number,
  extra: Extra = {},
) {
  const seen: TranslationCheckpoint[] = [];
  let last = from;
  const onCheckpoint = (checkpoint: TranslationCheckpoint) => {
    seen.push(saved(checkpoint));
    // Stopped before a call, the caller keeps what it saved before.
    if (seen.length === stopAt && checkpoint.unanswered !== undefined) throw STOP;
    last = saved(checkpoint);
    if (seen.length === stopAt) throw STOP;
  };
  const result = await run(model, { ...extra, onCheckpoint, ...(from === undefined ? {} : { continueFrom: from }) }).catch(
    (error: unknown) => {
      if (error !== STOP) throw error;
      return undefined;
    },
  );
  // A stop before a call keeps the earlier checkpoint, whose own call did end.
  return { result, last: last?.unanswered === undefined ? last : seen.findLast(({ unanswered }) => unanswered === undefined), seen };
}

const shown = ({ translations, outcomes, usage, batchCount }: Result) => ({ translations, outcomes, usage, batchCount });

describe("stopped anywhere and continued, a translation is the same as an uninterrupted one", () => {
  it.each(scenarios)("%s", async (_name, scenario) => {
    const whole = providers(scenario.answer);
    const { result: expected, seen } = await process(scenario, whole.model, undefined, Infinity);
    if (expected === undefined) throw new Error("the uninterrupted run stopped");
    expect(seen).toHaveLength(whole.sent.length * 2);

    for (let stopAt = 1; stopAt <= seen.length; stopAt++) {
      const world = providers(scenario.answer);
      const first = await process(scenario, world.model, undefined, stopAt);
      expect(first.result).toBeUndefined();
      const second = await process(scenario, world.model, first.last, Infinity);
      expect(world.sent).toEqual(whole.sent);
      expect(shown(second.result as Result)).toEqual(shown(expected));
    }

    // Stopped after every single answer.
    const world = providers(scenario.answer);
    let last: TranslationCheckpoint | undefined;
    let result: Result | undefined;
    for (let turn = 0; turn <= whole.sent.length && result === undefined; turn++) {
      ({ result, last } = await process(scenario, world.model, last, 2));
    }
    expect(world.sent).toEqual(whole.sent);
    expect(shown(result as Result)).toEqual(shown(expected));
  });

  it.each(scenarios)("without checkpoints: %s", async (_name, scenario) => {
    const plain = providers(scenario.answer);
    const withCheckpoints = providers(scenario.answer);
    const expected = await scenario.run(plain.model, {});
    const { result } = await process(scenario, withCheckpoints.model, undefined, Infinity);
    expect(withCheckpoints.sent).toEqual(plain.sent);
    // Only a provider failure's wording differs.
    const wordless = ({ outcomes, ...rest }: Result) => ({
      ...rest,
      outcomes: [...(outcomes ?? [])].map(([id, outcome]) => [
        id,
        outcome.status === "failed" ? { ...outcome, reasons: outcome.reasons.length } : outcome,
      ]),
    });
    expect(wordless(result as Result)).toEqual(wordless(expected));
  });
});

it.each([
  ["document, split for prompt size: corrections", ["01", "23"]],
  ["document, resend split for prompt size: corrections", ["0123", "1", "3"]],
  ["catalog, split for prompt size: corrections", ["01", "1", "1", "23"]],
])("the scenarios above really split: %s", async (name, expected) => {
  const scenario = new Map(scenarios).get(name);
  if (scenario === undefined) throw new Error("no such scenario");
  const { sent, model } = providers(scenario.answer);
  await scenario.run(model, {});
  expect(
    sent.map(({ userPrompt }) =>
      promptSegments(userPrompt)
        .map(({ id }) => id.at(-1))
        .join(""),
    ),
  ).toEqual(expected);
});

const crashAt = async (
  scenario: Scenario,
  world: ReturnType<typeof providers>,
  call: number,
  from?: TranslationCheckpoint,
  extra?: Extra,
) => {
  let last = from;
  let calls = 0;
  await scenario
    .run(
      (modelId) => ({
        modelId,
        translate: (...args) => {
          const answer = world.model(modelId).translate(...args);
          calls += 1;
          return calls === call
            ? answer.then(
                () => Promise.reject(STOP),
                () => Promise.reject(STOP),
              )
            : answer;
        },
      }),
      {
        ...extra,
        ...(from === undefined ? {} : { continueFrom: from }),
        onCheckpoint: (checkpoint) => {
          // The process is gone once the answer to `call` was due, so nothing after it is saved.
          if (calls >= call) throw STOP;
          last = saved(checkpoint);
        },
      },
    )
    .catch(() => undefined);
  return last;
};

describe("an answer lost in a crash", () => {
  const kinds: Array<[string, Scenario]> = [
    ["document", { answer: breaking((_asked, id) => id.endsWith("1")), run: documents({}, ["a", "b"]) }],
    ["catalog", { answer: breaking((_asked, id) => id.endsWith("1")), run: catalog({}, ["a", "b"]) }],
  ];

  it.each(kinds)("counts by default, so a batch never makes more calls: %s", async (_kind, scenario) => {
    for (const call of [1, 2, 3]) {
      const world = providers(scenario.answer);
      const last = await crashAt(scenario, world, call);
      expect(last?.unanswered?.segmentIds.length).toBeGreaterThan(0);
      const { result, seen } = await process(scenario, world.model, last, Infinity);
      expect(world.sent.map(({ modelId }) => modelId)).toEqual(["a", "a", "b"]);
      const { calls } = seen.at(-1) ?? { calls: last?.calls ?? [] };
      if (call < 3) expect(calls.map(({ lost }) => lost)).toEqual([1, 2, 3].map((n) => (n === call ? "counted" : undefined)));
      expect([...(result?.outcomes?.values() ?? [])].at(1)).toMatchObject({ status: "failed", attempts: 3 });
      expect([...(result?.usage?.values() ?? [])].map((usage) => (usage as { calls: number }).calls)).toEqual([2, 1]);
    }
  });

  it.each(kinds)("can be forgiven once, and stays readable across crashes: %s", async (_kind, scenario) => {
    const world = providers(scenario.answer);
    const first = await crashAt(scenario, world, 1);
    const second = await crashAt(scenario, world, 2, first, { countLostAnswer: false });
    expect(second?.calls.map(({ lost }) => lost)).toEqual(["not-counted", undefined]);
    expect(second?.unanswered).toBeDefined();
    const { result, seen } = await process(scenario, world.model, second, Infinity, { countLostAnswer: true });
    expect(seen.at(-1)?.calls.map(({ lost }) => lost)).toEqual(["not-counted", undefined, "counted", undefined]);
    expect(world.sent.map(({ modelId }) => modelId)).toEqual(["a", "a", "a", "b"]);
    expect([...(result?.outcomes?.values() ?? [])].at(1)).toMatchObject({ status: "failed", attempts: 3 });
  });

  it.each(kinds)("a forgiven one makes the same requests as if nothing happened: %s", async (_kind, scenario) => {
    const whole = providers(scenario.answer);
    const { result: expected } = await process(scenario, whole.model, undefined, Infinity);
    const world = providers(scenario.answer);
    const last = await crashAt(scenario, world, 2);
    const { result } = await process(scenario, world.model, last, Infinity, { countLostAnswer: false });
    expect(world.sent).toEqual([whole.sent[0], whole.sent[1], whole.sent[1], whole.sent[2]]);
    expect(result?.outcomes).toEqual(expected?.outcomes);
  });
});

describe("stopping", () => {
  const paths: Array<[string, (options: Partial<TranslateSegmentsOptions & TranslateCatalogEntriesOptions>) => Scenario["run"]]> = [
    ["document", documents],
    ["catalog", catalog],
  ];

  it.each(paths)("waits for the save before the call goes out: %s", async (_path, path) => {
    const { sent, model } = providers(good);
    const order: string[] = [];
    await path({})(model, {
      onCheckpoint: async ({ unanswered }) => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push(`${unanswered === undefined ? "answered" : "starting"} after ${sent.length} calls`);
      },
    });
    expect(order).toEqual(["starting after 0 calls", "answered after 1 calls"]);
  });

  it.each(paths)("doesn't wait for the retry delay, and throws what the caller threw: %s", async (_path, path) => {
    for (const reason of [STOP, "a string", new PermanentProviderError("mine")]) {
      const { sent, model } = providers(failing({ 1: busy }, good));
      const startedAt = performance.now();
      const run = path({ retryMinTimeoutMs: 60_000 })(model, {
        onCheckpoint: ({ unanswered }) => {
          if (unanswered === undefined) throw reason;
        },
      });
      await expect(run).rejects.toBe(reason);
      expect(performance.now() - startedAt).toBeLessThan(5000);
      expect(sent).toHaveLength(1);
    }
  });

  it.each(paths)(
    "continues without the retry delay: %s",
    async (_path, path) => {
      const world = providers(failing({ 1: busy }, good));
      const run = path({ retryMinTimeoutMs: 60_000 });
      const { last } = await process({ run }, world.model, undefined, 2);
      const { result } = await process({ run }, world.model, last, Infinity);
      expect(result?.translations.size).toBe(4);
    },
    5000,
  );

  it.each(paths)("a call that never started, because the caller cancelled while saving, doesn't look lost: %s", async (_path, path) => {
    const { sent, model } = providers(good);
    const cancel = new AbortController();
    const seen: TranslationCheckpoint[] = [];
    const run = path({})(model, {
      signal: cancel.signal,
      onCheckpoint: (checkpoint) => {
        seen.push(checkpoint);
        cancel.abort(STOP);
      },
    });
    await expect(run).rejects.toBe(STOP);
    expect(sent).toHaveLength(0);
    expect(seen.at(-1)?.unanswered).toBeUndefined();
  });

  it.each(paths)("a call cut off by cancellation or the deadline stays unanswered: %s", async (_path, path) => {
    const hanging = (modelId: string): Translator => ({ modelId, translate: () => new Promise(() => undefined) });
    const seen: TranslationCheckpoint[] = [];
    await path({})(hanging, { deadline: Date.now() + 20, onCheckpoint: (checkpoint) => void seen.push(checkpoint) });
    expect(seen.at(-1)?.unanswered?.modelId).toBe("a");
    expect(seen.at(-1)?.calls).toEqual([]);
  });

  it.each(paths)("reports a replayed call to no callback, and counts it once: %s", async (_path, path) => {
    const world = providers(
      failing(
        { 1: busy },
        breaking(({ n }) => n === 2),
      ),
    );
    const events: string[] = [];
    const extra: Extra = {
      onBatchAttempt: ({ attempt }) => void events.push(`attempt ${attempt}`),
      onRetry: ({ attempt }) => void events.push(`retry ${attempt}`),
    };
    const { last } = await process({ run: path({}) }, world.model, undefined, 4, extra);
    expect(events.filter((event) => event.startsWith("attempt"))).toEqual(["attempt 1", path === catalog ? "attempt 1" : "attempt 2"]);
    events.length = 0;
    const { result } = await process({ run: path({}) }, world.model, last, Infinity, extra);
    expect(events).toEqual([path === catalog ? "attempt 1" : "attempt 3"]);
    expect([...(result?.usage?.values() ?? [])]).toEqual([
      { calls: 3, inputTokens: 60, cachedInputTokens: 0, outputTokens: 6, reasoningTokens: 0, unreportedCalls: 0 },
    ]);
    expect([...(result?.outcomes?.values() ?? [])].map(({ attempts }) => attempts)).toEqual([3, 3, 3, 3]);
  });

  it.each(paths)("totals invalid token counts the same when continued, in plain JSON: %s", async (_path, path) => {
    const reports = [
      { inputTokens: Number.NaN, outputTokens: 1 },
      { inputTokens: 20, outputTokens: 2, cachedInputTokens: Number.POSITIVE_INFINITY, reasoningTokens: -1 },
    ];
    const run = path({ inputTokenBudget: 25, ...TWO_PER_BATCH });
    const reporting = () => {
      const { sent, model } = providers(good);
      return (modelId: string): Translator => ({
        modelId,
        translate: (systemPrompt, userPrompt, signal, onResponse) =>
          model(modelId).translate(systemPrompt, userPrompt, signal, () => onResponse?.(reports[sent.length - 1] ?? {})),
      });
    };
    const { result: expected, seen } = await process({ run }, reporting(), undefined, Infinity);
    const totals = [...(expected?.usage ?? [])];
    expect(totals).toEqual([
      ["a", { calls: 2, inputTokens: 20, cachedInputTokens: 0, outputTokens: 2, reasoningTokens: 0, unreportedCalls: 1 }],
    ]);
    expect(JSON.parse(JSON.stringify(totals))).toStrictEqual(totals);

    for (let stopAt = 1; stopAt <= seen.length; stopAt++) {
      const model = reporting();
      const { last } = await process({ run }, model, undefined, stopAt);
      const { result } = await process({ run }, model, last, Infinity);
      expect([...(result?.usage ?? [])]).toEqual(totals);
    }
  });

  it.each(paths)("judges each answer once, so what a validator accepted stays accepted: %s", async (_path, path) => {
    const whole = providers(good);
    const { result: expected, seen } = await process({ run: path({ validator: moodyValidator() }) }, whole.model, undefined, Infinity);
    expect(whole.sent).toHaveLength(2);
    const world = providers(good);
    const last = seen.find(({ calls, findings, unanswered }) => calls.length === 1 && findings.length === 1 && unanswered !== undefined);
    world.sent.push(...whole.sent.slice(0, 1));
    const accepting = path({ validator: () => [] });
    const { result } = await process({ run: accepting }, world.model, last, Infinity, { countLostAnswer: false });
    expect(world.sent).toEqual(whole.sent);
    expect([...(result?.translations ?? [])]).toEqual([...(expected?.translations ?? [])]);
  });
});

describe("a deadline that already passed", () => {
  it.each([
    ["document", documents({ inputTokenBudget: 25 })],
    ["catalog", catalog(TWO_PER_BATCH)],
  ])("still returns what was accepted, without a call: %s", async (_path, run) => {
    // Call 1 answers a batch with one text wrong, and call 2 corrects or answers others.
    const scenario = { answer: breaking(({ n }, id) => n === 1 && id.endsWith("0")), run };
    const whole = providers(scenario.answer);
    const { seen } = await process(scenario, whole.model, undefined, Infinity);
    for (const checkpoint of seen) {
      const world = providers(scenario.answer);
      const result = await run(world.model, { continueFrom: checkpoint, deadline: Date.now() - 1000 });
      expect(world.sent).toEqual([]);
      const answered = new Set(checkpoint.calls.flatMap(({ segmentIds }) => segmentIds));
      const outcomes = [...(result.outcomes ?? [])];
      expect(outcomes).toHaveLength(4);
      const failed = outcomes.filter(([, outcome]) => outcome.status === "failed");
      for (const [, outcome] of failed) expect(outcome).toMatchObject({ codes: expect.arrayContaining(["DEADLINE_EXCEEDED"]) as unknown });
      // The one wrong answer is accepted only once its correction came.
      const corrected = checkpoint.calls.filter(({ segmentIds }) => segmentIds.some((id) => id.endsWith("0"))).length > 1;
      expect(result.translations.size).toBe(answered.size - (answered.size > 0 && !corrected ? 1 : 0));
    }
  });
});

describe("a checkpoint that doesn't fit", () => {
  const scenario: Scenario = {
    answer: breaking(({ n }) => n === 1),
    run: documents({ maxRetries: 3, glossary: { ...EMPTY_GLOSSARY, doNotTranslate: ["Bell"] } }),
  };
  const made = async () => {
    const { seen } = await process(scenario, providers(scenario.answer).model, undefined, Infinity);
    const last = seen.find(({ calls }) => calls.length === 1);
    if (last === undefined) throw new Error("no checkpoint");
    return last;
  };
  const refused = async (run: Scenario["run"], checkpoint: unknown, reason: RegExp) => {
    const { sent, model } = providers(good);
    const seen: unknown[] = [];
    const error = await run(model, {
      continueFrom: checkpoint as TranslationCheckpoint,
      onCheckpoint: (next) => void seen.push(next),
    }).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CheckpointError);
    expect((error as Error).message).toMatch(reason);
    expect(sent).toEqual([]);
    expect(seen).toEqual([]);
  };

  it.each<[string, (checkpoint: TranslationCheckpoint) => unknown, RegExp]>([
    ["nothing", () => null, /damaged/],
    ["text", () => "{}", /damaged/],
    ["an empty object", () => ({}), /damaged/],
    ["a later version", (c) => ({ ...c, version: 2 }), /version/],
    ["no calls", ({ calls: _calls, ...c }) => c, /damaged/],
    ["no findings", ({ findings: _findings, ...c }) => c, /damaged/],
    ["a call without an ending", (c) => ({ ...c, calls: [{ modelId: "a", segmentIds: ["s0"] }] }), /damaged/],
    ["a call with two endings", (c) => ({ ...c, calls: c.calls.map((call) => ({ ...call, lost: "counted" })) }), /damaged/],
    ["a missing translation", (c) => ({ ...c, calls: c.calls.map((call) => ({ ...call, translations: ["x"] })) }), /damaged/],
    ["an empty translation", (c) => ({ ...c, calls: c.calls.map((call) => ({ ...call, translations: ["", "x", "x", "x"] })) }), /damaged/],
    [
      "an unknown failure",
      (c) => ({ ...c, calls: [{ modelId: "a", segmentIds: ["s0"], failure: { type: "new", message: "" } }] }),
      /damaged/,
    ],
    ["a finding without text", (c) => ({ ...c, findings: [[{ id: "s0", severity: "blocking" }]] }), /damaged/],
    ["findings no check asks for", (c) => ({ ...c, findings: [[]] }), /not the ones/],
    ["a call to another model", (c) => ({ ...c, calls: c.calls.map((call) => ({ ...call, modelId: "z" })) }), /not the ones/],
    [
      "calls split another way, as after an upgrade",
      (c) => ({ ...c, calls: [{ modelId: "a", segmentIds: ["s0", "s1"], translations: ["x", "y"] }] }),
      /not the ones/,
    ],
    ["more calls than the batch may make", (c) => ({ ...c, calls: Array.from({ length: 9 }, () => c.calls[0]) }), /not the ones/],
    ["an unanswered call to nothing", (c) => ({ ...c, unanswered: { modelId: "a", segmentIds: [] } }), /damaged/],
  ])("is refused before any call: %s", async (_name, change, reason) => {
    await refused(scenario.run, change(await made()), reason);
  });

  it.each<[string, Partial<TranslateSegmentsOptions>, string[]]>([
    ["other segments", { segments: segments.map((segment) => ({ ...segment, text: `${segment.text}!` })) }, ["a"]],
    ["fewer segments", { segments: segments.slice(1) }, ["a"]],
    ["another language", { targetLocale: "fr" }, ["a"]],
    ["another glossary", { glossary: EMPTY_GLOSSARY }, ["a"]],
    ["another chain", {}, ["a", "b"]],
    ["another limit on calls", { maxRetries: 1 }, ["a"]],
    ["another batch size", { inputTokenBudget: 25 }, ["a"]],
    ["another prompt ceiling", { maxPromptTokens: 5000 }, ["a"]],
    ["other instructions", { callerInstructions: "Be brief" }, ["a"]],
  ])("is refused with %s", async (_name, options, chain) => {
    const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: ["Bell"] };
    await refused(documents({ maxRetries: 3, glossary, ...options }, chain), await made(), /another input or other options/);
  });

  it("is refused with the glossary's terms in another order, which the prompt follows", async () => {
    const terms = Object.entries({ page: { translation: "página" }, door: { translation: "porta" } });
    const withTerms = (list: typeof terms) =>
      documents({ glossary: { ...EMPTY_GLOSSARY, preferredTranslations: Object.fromEntries(list) } });
    const { sent, model } = providers(good);
    const { last } = await process({ run: withTerms(terms) }, model, undefined, 2);
    await withTerms(terms.toReversed())(model, {});
    expect(sent[1]?.systemPrompt).not.toBe(sent[0]?.systemPrompt);
    await refused(withTerms(terms.toReversed()), last, /another input or other options/);
  });

  it("is refused by the other kind of translation", async () => {
    await refused(catalog({}), await made(), /another input or other options/);
  });

  it("still tells how many calls were made", async () => {
    const checkpoint = { ...(await made()), input: "of an older release" };
    await refused(scenario.run, checkpoint, /another input/);
    expect(checkpoint.calls).toHaveLength(1);
  });

  it("fits whatever may change between two turns", async () => {
    const world = providers(scenario.answer);
    const { last } = await process(scenario, world.model, undefined, 2);
    const result = await documents({
      maxRetries: 3,
      glossary: { ...EMPTY_GLOSSARY, doNotTranslate: ["Bell"] },
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
      onRetry: () => undefined,
      onBatchAttempt: () => undefined,
      retryMinTimeoutMs: 1,
    })(world.model, {
      ...(last === undefined ? {} : { continueFrom: last }),
      countLostAnswer: false,
      deadline: Date.now() + 60_000,
      signal: new AbortController().signal,
    });
    expect(result.translations.size).toBe(4);
  });
});

it("needs a document's batches one after another", async () => {
  const { sent, model } = providers(good);
  await expect(documents({ concurrency: 2 })(model, { onCheckpoint: () => undefined })).rejects.toThrow("leave concurrency at 1");
  expect(sent).toEqual([]);
});

it("holds no key, prompt or provider text", async () => {
  for (const [, scenario] of scenarios) {
    const { sent, model } = providers(scenario.answer);
    const { seen } = await process(scenario, model, undefined, Infinity);
    const text = JSON.stringify(seen);
    for (const secret of [KEY, PROVIDER_TEXT]) expect(text).not.toContain(secret);
    for (const { systemPrompt } of sent)
      for (const line of systemPrompt.split("\n")) if (line.length > 20) expect(text).not.toContain(line);
  }
});

const savedByV1 = {
  document: documents({ maxRetries: 6, inputTokenBudget: 25, validator: () => [] }, ["a", "b"]),
  catalog: catalog({ ...TWO_PER_BATCH, maxRetries: 4, validator: () => [] }, ["a", "b"]),
  "every kind of ending": documents({ maxRetries: 12, inputTokenBudget: 25, validator: () => [] }, ["a", "b", "c"]),
};
const savedCheckpoints = () =>
  JSON.parse(readFileSync(new URL("./fixtures/checkpoint-v1.json", import.meta.url), "utf8")) as Record<
    keyof typeof savedByV1,
    TranslationCheckpoint
  >;

// If this fails, translations stopped before an upgrade can't go on after it. Raise the version in `checkpoint.ts` and save the file again.
it.each(["document", "catalog", "every kind of ending"] as const)(
  "continues from a checkpoint an earlier release saved: %s",
  async (kind) => {
    const { sent, model } = providers(good);
    const result = await savedByV1[kind](model, { continueFrom: savedCheckpoints()[kind] });
    // The document's first batch still has a wrong answer, whose resend goes to the second model.
    const expected = {
      document: [
        ["a", ["s2", "s3"]],
        ["b", ["s1"]],
      ],
      catalog: [["a", ["catalog:2", "catalog:3"]]],
      "every kind of ending": [["c", ["s0"]]],
    };
    expect(sent.map(({ modelId, userPrompt }) => [modelId, promptSegments(userPrompt).map(({ id }) => id)])).toEqual(expected[kind]);
    const sources = kind === "catalog" ? entries.map(({ key, source }) => [key, source]) : segments.map(({ id, text }) => [id, text]);
    // A broken header failed the last batch for good.
    const translated = kind === "every kind of ending" ? sources.slice(0, 2) : sources;
    expect(Object.fromEntries(result.translations)).toEqual(Object.fromEntries(translated.map(([id, text = ""]) => [id, PT(text)])));
    if (kind !== "every kind of ending") return;
    expect(sent[0]?.systemPrompt).toContain("too long");
    for (const id of ["s2", "s3"]) expect(result.outcomes?.get(id)).toMatchObject({ status: "failed", codes: ["PROVIDER_ERROR"] });
  },
);

it("has every part of the format in the saved checkpoints", () => {
  const { calls, findings } = savedCheckpoints()["every kind of ending"];
  const failures = calls.flatMap(({ failure }) => failure ?? []);
  expect(new Set(failures.map(({ type }) => type))).toEqual(new Set(["permanent", "output-exhausted", "incomplete-reply", "other"]));
  for (const part of ["noRetry", "modelUnavailable", "maxTokens", "segmentId", "providerError"] as const)
    expect(
      failures.some((failure) => failure[part] !== undefined),
      part,
    ).toBe(true);
  expect(new Set(calls.flatMap(({ lost }) => lost ?? []))).toEqual(new Set(["counted", "not-counted"]));
  expect(findings.flat()).toEqual([{ id: "s0", severity: "blocking", message: "too long", rule: "length" }]);
});
