// Web APIs only: tests/translate-capacity.test.ts runs this on the source with SQLite, and tests/workerd/translate-capacity.test.ts on
// the built package with D1, R2 and the Durable Object. Time is the test's own on both.
import {
  ModelUnavailableError,
  OutputExhaustedError,
  PermanentProviderError,
  type ProviderErrorInfo,
  type ProviderResponseInfo,
} from "@cloudflare/polystella-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  CallReport,
  Capacity,
  CapacityAnswer,
  CapacityLimits,
  CapacityStatus,
  ImmediateCall,
  Permit,
} from "../../src/capacity/capacity.js";
import type { Entity } from "../../src/index.js";
import type { Constellation, ConstellationOptions, SnapshotStore, SqlDatabase, createConstellation } from "../../src/server/index.js";
import { asSeenNow, previewing, readingEverything, type EverythingAnswer } from "../fixtures.js";
import type { CapacityWorld, StartCapacity } from "./capacity.js";
// What each case of "without shared capacity" got before a request could ask for a slot.
import recorded from "./translate-without-capacity.json" with { type: "json" };

export interface TranslateCapacityHost {
  createConstellation: typeof createConstellation;
  storage(): { db: SqlDatabase; snapshots: SnapshotStore };
  startCapacity: StartCapacity;
  /** Only in workerd, where the coordinator is an object that can answer late. */
  durableCapacity?: (namespace: { getByName(name: string): Capacity }) => Capacity;
}

/** One call the fake provider got. */
interface Call {
  model: string;
  target: string;
  /** The texts, as in the prompt. */
  text: string;
  signal: AbortSignal | undefined;
  at: number;
  reply(used?: ProviderResponseInfo): string;
}
interface Problem {
  code: string;
  message?: string;
  segment?: string;
}
interface Answer {
  requestId: string;
  replayOf?: string;
  status?: string;
  code?: string;
  error?: string;
  results?: Record<string, { status: string; content?: unknown; modelsUsed: string[]; errors: Problem[] }>;
  usage?: { calls: number };
  retryAfterSeconds?: number;
}
interface Logged {
  requestId: string;
  status: number;
  error?: string;
  translation?: Record<string, unknown> & { waitedMs?: number };
}
interface Sent {
  status: number;
  answer: Answer;
  retryAfter: string | null;
  tookMs: number;
  record: Logged;
}
interface Running {
  sent?: Sent;
}

const ORIGIN = "https://constellation.test";
const ADMIN = "inger@example.com";
const JSON_BODY = { "content-type": "application/json" };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 86_400_000;
const LOCALES = ["fr-FR", "pt-PT", "de-DE"];
/** With the default limit of 50 s for a request. */
const FIRST_WAIT = 10 * SECOND;
/** How long it asks for a slot: the last half second is for the answer. */
const ASKED = 9.5 * SECOND;
/** With a second model there is another answer to wait for, so it asks for the first one half a second less. */
const ASKED_OF_TWO = 9 * SECOND;
const STOP_AT = 45 * SECOND;
const HELLO = { project: "bookshop", content: "Hello", targetLocales: ["fr-FR"] };
/** Its chain is alpha, then beta. The bookshop has only alpha. */
const WITH_FALLBACK = { ...HELLO, project: "library" };
/** The chain of the archive, but for pt-PT it is zeta alone. */
const SIX_MODELS = ["alpha", "beta", "gamma", "delta", "epsilon", "zeta"];
const SECRET_WORDS = "PROVIDER-WORDS account 1234";

/** `count` paragraphs that each fill one call. */
const paragraphs = (count: number): string =>
  Array.from({ length: count }, (_, index) => `${index + 1} ${"word ".repeat(900).trim()}`).join("\n\n");
const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);
const wait = (ms: number): Promise<void> => (ms > 0 ? new Promise((done) => setTimeout(done, ms)) : Promise.resolve());
const providerError = (info: ProviderErrorInfo): Error => Object.assign(new Error(SECRET_WORDS), { providerError: info });

const project = (id: string): Entity => ({
  kind: "project",
  value: {
    id,
    name: id,
    locales: LOCALES,
    sourceLocale: "en-GB",
    useShared: { rules: true, dnt: true, terms: true },
    sources: [{ id: "default", name: "Default" }],
  },
});

export function defineTranslateCapacityScenario(host: TranslateCapacityHost, where: string): void {
  describe(`people who wait for a translation ${where}`, { timeout: 60_000 }, () => {
    const { setTimeout: realTimeout } = globalThis;
    let store: SqlDatabase;
    let snapshots: SnapshotStore;
    let secret: string;
    /** Of an account that may also read the glossary. */
    let readerSecret: string;
    let world: CapacityWorld;
    let app: Constellation;
    let provider: (call: Call) => string | Promise<string>;
    let calls: Call[];
    let logged: Logged[];
    let background: Promise<unknown>[];
    let printed: ReturnType<typeof vi.spyOn>;
    /** What the app asked the coordinator, what it got, and what it gave back. */
    let asks: ImmediateCall[];
    let granted: Permit[];
    let released: { id: string; last: CallReport | undefined }[];
    /** Stand between the app and the coordinator. */
    let acquire: (call: ImmediateCall) => Promise<CapacityAnswer>;
    let release: (permit: Pick<Permit, "id" | "model">, last?: CallReport) => Promise<boolean>;
    let status: Capacity["status"];
    /** How often the app asked with which limits the coordinator runs. */
    let limitsRead: number;
    /** Calls the request still waits for. */
    let inFlight: number;
    let mostInFlight: number;
    /** Work beside the requests, done after each step of the clock. */
    let everyStep: (() => Promise<void>)[];
    let busy = 0;

    const whileBusy = <T>(work: Promise<T>): Promise<T> => {
      busy += 1;
      return work.finally(() => (busy -= 1));
    };
    const db: SqlDatabase = {
      all: (sql, params) => whileBusy(store.all(sql, params)),
      batch: (statements) => whileBusy(store.batch(statements)),
    };
    const never = () => Promise.reject(new Error("a request has no use for this"));
    const capacity: Capacity = {
      async acquireImmediate(call) {
        asks.push(call);
        const answer = await acquire(call);
        if (answer.granted) granted.push(answer.permit);
        return answer;
      },
      release(permit, last) {
        released.push({ id: permit.id, last });
        return release(permit, last);
      },
      acquireBackground: never,
      leave: never,
      renew: never,
      pause: never,
      resume: never,
      status() {
        limitsRead += 1;
        return status();
      },
    };
    const permitsOut = (): number => granted.length - new Set(released.map(({ id }) => id)).size;

    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      readingEverything(previewing(host.createConstellation))({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email: ADMIN }),
        models: { available: SIX_MODELS.map((id) => ({ id })) },
        translationLimits: { documentBytes: 1_000_000 },
        log: (record) => logged.push(JSON.parse(JSON.stringify(record)) as Logged),
        waitUntil: (work) => background.push(work),
        translator: (model) => ({
          modelId: model,
          async translate(system, prompt, signal, onResponse) {
            const parts = prompt.split(/^@@([^@\n]+)@@$/m).slice(1);
            const target = /^Translate from .* \(([\w-]+)\)\.$/m.exec(system)?.[1] ?? "?";
            const texts = parts.filter((_, index) => index % 2 === 1).map((text) => text.trim());
            const call: Call = {
              model,
              target,
              text: texts.join(" "),
              signal,
              at: Date.now(),
              reply(used = { inputTokens: 100, outputTokens: 10 }) {
                onResponse?.(used);
                return texts.map((text, index) => `@@${parts[2 * index]}@@\n${target}: ${text}\n`).join("\n");
              },
            };
            calls.push(call);
            inFlight += 1;
            mostInFlight = Math.max(mostInFlight, inFlight);
            let isOver = false;
            const over = (): void => {
              if (!isOver) inFlight -= 1;
              isOver = true;
            };
            signal?.addEventListener("abort", over, { once: true });
            if (capacityIsOn) expect(permitsOut(), "permits out, for the calls in flight").toBeGreaterThanOrEqual(inFlight);
            try {
              return await provider(call);
            } finally {
              over();
            }
          },
        }),
        ...(capacityIsOn ? { capacity } : {}),
        ...options,
      });
    let capacityIsOn = false;

    async function admin(path: string, body: unknown): Promise<unknown> {
      const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: JSON_BODY, body: JSON.stringify(body) }));
      const answer = (await response.json()) as { error?: string };
      expect(response.status, answer.error).toBe(200);
      return answer;
    }

    /** Lets everything happen that needs no time to pass. */
    async function settle(): Promise<void> {
      for (let quiet = 0; quiet < 3; quiet = busy === 0 ? quiet + 1 : 0) {
        await new Promise((resume) => realTimeout(resume, 0));
        // The coordinator does one thing after another, so whatever was asked before is answered by then.
        await world.capacity.status();
      }
    }
    async function pass(ms: number, step = 500): Promise<void> {
      await settle();
      for (let left = ms; left > 0; left -= step) {
        await world.advance(Math.min(step, left));
        await settle();
        for (const work of everyStep) await work();
      }
    }

    interface Sender {
      key?: string;
      on?: Constellation;
      signal?: AbortSignal;
      as?: string;
    }
    function start(body: object, { key, on = app, signal, as = secret }: Sender = {}): Running {
      const running: Running = {};
      const sentAt = Date.now();
      const headers = { ...JSON_BODY, authorization: `Bearer ${as}`, ...(key === undefined ? {} : { "idempotency-key": key }) };
      const request = new Request(`${ORIGIN}/api/v1/translate`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      void on.fetch(request).then(async (response) => {
        const tookMs = Date.now() - sentAt;
        const answer = (await response.json()) as Answer;
        const [record] = logged.filter(({ requestId }) => requestId === response.headers.get("x-request-id"));
        if (!record) throw new Error("no log record");
        running.sent = { status: response.status, answer, retryAfter: response.headers.get("retry-after"), tookMs, record };
      });
      return running;
    }
    async function finish(running: Running, step = 500): Promise<Sent> {
      await settle();
      for (let steps = 0; !running.sent; steps += 1) {
        if (steps * step > 2 * MINUTE) throw new Error("no answer");
        await pass(step, step);
      }
      return running.sent;
    }
    const send = (...request: Parameters<typeof start>): Promise<Sent> => finish(start(...request));

    /** As soon as one model has a pool, each of them needs one. */
    const begin = async ({ pools, ...limits }: Partial<CapacityLimits> = {}): Promise<void> => {
      const others = Object.fromEntries(SIX_MODELS.map((model) => [model, {}]));
      world = await host.startCapacity(pools ? { ...limits, pools: { ...others, ...pools } } : limits);
    };
    /** Other people and jobs take every place `model` has, until the returned function gives back the places people have. */
    async function takeEverything({ model = "alpha", tokens = 1 } = {}): Promise<() => Promise<void>> {
      const people: Permit[] = [];
      for (let job = 0; ; job += 1) {
        const call = { model, project: "other", tokens, jobId: `other-${job}`, locale: "pt-PT" };
        if ((await world.capacity.acquireBackground(call)).granted) continue;
        await world.capacity.leave(call);
        break;
      }
      for (;;) {
        const answer = await world.capacity.acquireImmediate({ model, project: "other", tokens, waitMs: 0 });
        if (!answer.granted) break;
        people.push(answer.permit);
      }
      return async () => {
        for (const permit of people) await world.capacity.release(permit);
      };
    }
    /** Jobs that always want more, each call taking 3 s. */
    function endlessBackground({ tokens = 1 } = {}): { started: number } {
      const seen = { started: 0 };
      const workers = range(8).map((job) => ({
        call: { model: "alpha", project: `project of ${job}`, tokens, jobId: `job-${job}`, locale: "pt-PT" },
        permit: undefined as Permit | undefined,
        endsAt: 0,
      }));
      everyStep.push(async () => {
        for (const worker of workers) {
          if (worker.permit && worker.endsAt > Date.now()) continue;
          let answer = worker.permit ? await world.capacity.renew(worker.permit, tokens) : undefined;
          if (worker.permit && !answer?.granted) await world.capacity.release(worker.permit);
          if (!answer?.granted) answer = await world.capacity.acquireBackground(worker.call);
          worker.permit = answer.granted ? answer.permit : undefined;
          if (!answer.granted) continue;
          worker.endsAt = Date.now() + 3 * SECOND;
          seen.started += 1;
        }
      });
      return seen;
    }
    /** The coordinator's answer when nothing gets free for the whole wait. */
    const busyAfterWaiting = async ({ waitMs }: ImmediateCall): Promise<CapacityAnswer> => {
      await wait(waitMs);
      return { granted: false, reason: "busy" };
    };
    /** The way to the coordinator and back takes a moment too. */
    const busyAMomentLater: typeof acquire = async (call) => {
      const answer = await busyAfterWaiting(call);
      await wait(100);
      return answer;
    };
    /** Lets the first `count` asks through, and nothing after them. */
    const onlyFirst =
      (count: number): typeof acquire =>
      (call) =>
        asks.length <= count ? world.capacity.acquireImmediate(call) : busyAfterWaiting(call);
    const codes = ({ answer }: Sent, locale = "fr-FR"): string[] => [...new Set(answer.results?.[locale]?.errors.map(({ code }) => code))];
    const isTryAgain = (sent: Sent): void => {
      expect(sent).toMatchObject({ status: 503, answer: { code: "CAPACITY_UNAVAILABLE", error: expect.any(String) } });
      expect(Number(sent.retryAfter)).toBeGreaterThanOrEqual(1);
      expect(Number.isInteger(Number(sent.retryAfter))).toBe(true);
      expect(sent.answer.retryAfterSeconds).toBe(Number(sent.retryAfter));
      expect(sent.answer.usage?.calls ?? 0).toBe(0);
    };
    /** Sending the same again could pay twice, so the status doesn't invite to it. The body still says when there may be a slot. */
    const isFailed = (sent: Sent): void => {
      expect(sent).toMatchObject({ status: 500, retryAfter: null, answer: { code: "TRANSLATION_FAILED", error: expect.any(String) } });
      expect(sent.answer.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    };

    beforeAll(async () => {
      ({ db: store, snapshots } = host.storage());
      [logged, background] = [[], []];
      capacityIsOn = false;
      app = build();
      const state = async () => (await (await app.fetch(new Request(`${ORIGIN}/api/state`))).json()) as EverythingAnswer;
      const basket = {
        id: "basket",
        scope: { project: "shared", source: "all", locale: "fr-FR" },
        source: "Basket",
        translation: "Panier",
      };
      const items = [
        ...["bookshop", "library", "archive"].map((id) => ({ after: project(id) })),
        { after: { kind: "term", value: basket } satisfies Entity },
      ];
      const { drafts } = (await admin("/api/drafts", await asSeenNow({ items }, state))) as EverythingAnswer;
      await admin("/api/publish", { drafts, note: "" });
      const scope = { source: "all", locale: "global" };
      await admin("/api/model-settings", { scope: { ...scope, project: "library" }, settings: { chain: ["alpha", "beta"] }, revision: 0 });
      await admin("/api/model-settings", { scope: { ...scope, project: "archive" }, settings: { chain: SIX_MODELS }, revision: 0 });
      await admin("/api/model-settings", {
        scope: { ...scope, project: "archive", locale: "pt-PT" },
        settings: { chain: ["zeta"] },
        revision: 0,
      });
      const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate"] }];
      const account = (await admin("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })) as { key: { secret: string } };
      secret = account.key.secret;
      const reading = [{ project: "*", source: "*", locale: "*", permissions: ["translate", "glossary:read"] }];
      const reader = (await admin("/api/service-accounts", { name: "Reader", grants: reading, key: { name: "Reader" } })) as typeof account;
      readerSecret = reader.key.secret;
      capacityIsOn = true;
    });
    beforeEach(async () => {
      [calls, logged, background, asks, granted, released, everyStep] = [[], [], [], [], [], [], []];
      [inFlight, mostInFlight] = [0, 0];
      provider = (call) => call.reply();
      acquire = (call) => world.capacity.acquireImmediate(call);
      release = (permit, last) => world.capacity.release(permit, last);
      printed = vi.spyOn(console, "error").mockImplementation(() => {});
      const { subtle } = crypto;
      const digest = subtle.digest.bind(subtle);
      vi.spyOn(subtle, "digest").mockImplementation((...input) => whileBusy(digest(...input)));
      await store.batch([{ sql: "DELETE FROM translation_replays" }]);
      app = build();
      status = never;
      await app.fetch(new Request(`${ORIGIN}/ready`));
      [logged, limitsRead] = [[], 0];
      status = () => world.capacity.status();
      // Ahead of the real clock, so no alarm of a Durable Object goes off by itself.
      vi.useFakeTimers({ now: Date.now() + DAY, toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(async () => {
      try {
        // Whatever happened, no permit is out any more and nothing keeps the Worker alive.
        everyStep = [];
        await pass(5 * SECOND, SECOND);
        await Promise.all(background);
        expect(released.map(({ id }) => id).filter((id, index, all) => all.indexOf(id) === index)).toHaveLength(granted.length);
        expect((await world.capacity.status()).waiting.immediate).toBe(0);
        const lines = [...logged.map((record) => JSON.stringify(record)), ...printed.mock.calls.flat().map(String)].join("\n");
        for (const words of ["Hello", "word word", SECRET_WORDS, secret]) expect(lines).not.toContain(words);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    describe("beside endless background work", () => {
      const FULL: [string, Partial<CapacityLimits>, { tokens: number }][] = [
        ["every slot", { slots: 4, userSlots: 1 }, { tokens: 1 }],
        ["every call at once", { pools: { alpha: { callsAtOnce: 4 } } }, { tokens: 1 }],
        ["all requests per minute", { pools: { alpha: { requestsPerMinute: 8 } } }, { tokens: 1 }],
        ["all tokens per minute", { pools: { alpha: { tokensPerMinute: 20_000 } } }, { tokens: 2_000 }],
      ];

      it.each(FULL)("start within 10 seconds when it fills %s", async (_, limits, call) => {
        await begin(limits);
        const jobs = endlessBackground(call);
        await pass(20 * SECOND, SECOND);
        const probe = { model: "alpha", project: "probe", jobId: "probe", locale: "pt-PT", ...call };
        expect(await world.capacity.acquireBackground(probe)).toMatchObject({ granted: false });
        await world.capacity.leave(probe);
        const before = jobs.started;
        const sentAt = Date.now();
        const sent = await finish(start(HELLO), SECOND);
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(calls).toHaveLength(1);
        expect((calls[0] as Call).at - sentAt).toBeLessThanOrEqual(FIRST_WAIT);
        await pass(MINUTE, SECOND);
        expect(jobs.started).toBeGreaterThan(before);
      });

      it.each(FULL)("are told when to try again once other people use up the rest of %s", async (_, limits, call) => {
        await begin(limits);
        await takeEverything(call);
        const sent = await send(HELLO);
        isTryAgain(sent);
        expect(sent.answer).not.toHaveProperty("results");
        expect(sent.tookMs).toBeLessThanOrEqual(FIRST_WAIT);
        expect(calls).toEqual([]);
        expect(sent.record.translation).toEqual({ code: "CAPACITY_UNAVAILABLE", waitedMs: sent.tookMs });
        expect(sent.record.error).toBeUndefined();
      });

      it("all get an answer in time when they are many more than there are slots, and jobs still go on", async () => {
        await begin({ slots: 5, userSlots: 2 });
        const jobs = endlessBackground();
        provider = async (call) => {
          await wait(4 * SECOND);
          return call.reply();
        };
        await pass(5 * SECOND, SECOND);
        const before = jobs.started;
        const body = { ...HELLO, content: paragraphs(2), targetLocales: LOCALES };
        const crowd = range(12).map(() => start(body));
        const answers: Sent[] = [];
        for (const running of crowd) answers.push(await finish(running, SECOND));
        for (const sent of answers) {
          expect(sent.tookMs).toBeLessThanOrEqual(STOP_AT);
          expect(sent.record.translation?.waitedMs).toBeLessThanOrEqual(FIRST_WAIT);
          if (sent.status !== 200) isTryAgain(sent);
          else expect(["success", "partial"]).toContain(sent.answer.status);
        }
        expect(answers.filter(({ status }) => status === 200).length).toBeGreaterThan(0);
        expect(answers.filter(({ status }) => status === 503).length).toBeGreaterThan(0);
        expect(mostInFlight).toBeLessThanOrEqual(4);
        expect(jobs.started).toBeGreaterThan(before + 5);
      });
    });

    describe("wait for their first slot", () => {
      it.each([
        ["at the last moment", ASKED, 200],
        ["a millisecond later", ASKED + 1, 503],
      ])("and get an answer when one is free %s", async (_, freeAfter, status) => {
        const permitMs = 30 * SECOND;
        await begin({ permitMs });
        // Their permits run out by themselves, `freeAfter` after the request.
        await takeEverything();
        await pass(permitMs - freeAfter);
        const running = start(HELLO);
        await pass(ASKED - 1, ASKED - 1);
        expect(running.sent).toBeUndefined();
        expect(calls).toEqual([]);
        await pass(1);
        const sent = await finish(running);
        expect(sent.status).toBe(status);
        expect(sent.tookMs).toBe(ASKED);
        expect(sent.record.translation?.waitedMs).toBe(ASKED);
      });

      it("only once, however many locales, batches, sizes and models they ask for", async () => {
        await begin();
        await takeEverything();
        const shorter = "word ".repeat(700).trim();
        const sent = await send({ ...WITH_FALLBACK, content: `${paragraphs(6)}\n\n${shorter}`, targetLocales: LOCALES });
        isTryAgain(sent);
        expect(sent.tookMs).toBe(ASKED);
        expect(asks.map(({ model }) => model)).toEqual(["alpha", "beta"]);
      });

      it("and ask each model only once, also when every answer takes a moment", async () => {
        await begin();
        acquire = busyAMomentLater;
        const sent = await finish(start({ ...WITH_FALLBACK, content: paragraphs(6), targetLocales: LOCALES }), 100);
        isTryAgain(sent);
        expect(asks.map(({ model, waitMs }) => [model, waitMs])).toEqual([
          ["alpha", ASKED_OF_TWO],
          ["beta", 400],
        ]);
        expect(sent.tookMs).toBe(ASKED + 100);
      });

      it.each([
        [5 * SECOND, [4 * SECOND, 500], ASKED],
        [9.8 * SECOND, [0, 0], 9.8 * SECOND],
      ] as const)("in the same 10 seconds when the limits take %i ms to come", async (slow, [waitMs, nextWaitMs], end) => {
        await begin();
        status = async () => {
          await wait(slow);
          return world.capacity.status();
        };
        const sentAt = Date.now();
        expect(await finish(start(WITH_FALLBACK), 100)).toMatchObject({ status: 200, tookMs: slow });
        expect(asks).toMatchObject([{ model: "alpha", waitMs }]);

        asks = [];
        acquire = busyAfterWaiting;
        const refused = await finish(start(WITH_FALLBACK), 100);
        isTryAgain(refused);
        expect(refused).toMatchObject({ tookMs: end, record: { translation: { waitedMs: end } } });
        expect(asks).toMatchObject([
          { model: "alpha", waitMs },
          { model: "beta", waitMs: nextWaitMs },
        ]);

        acquire = (call) => (call.model === "alpha" ? busyAfterWaiting(call) : world.capacity.acquireImmediate(call));
        const other = await finish(start(WITH_FALLBACK), 100);
        const tookMs = slow + waitMs;
        expect(other).toMatchObject({ status: 200, tookMs, answer: { results: { "fr-FR": { modelsUsed: ["beta"] } } } });
        expect(calls.map(({ at }) => at - sentAt)).toEqual([slow, slow + end + tookMs]);
      });

      it("in the same 10 seconds when every answer is slow", async () => {
        await begin();
        status = async () => {
          await wait(5 * SECOND);
          return world.capacity.status();
        };
        acquire = async (call) => {
          const answer = await world.capacity.acquireImmediate(call);
          await wait(6 * SECOND);
          return answer;
        };
        const sent = await finish(start(HELLO), 100);
        isTryAgain(sent);
        expect(sent.tookMs).toBe(FIRST_WAIT);
        await pass(2 * SECOND);
        expect([granted.length, released.length, calls.length]).toEqual([1, 1, 0]);
      });

      it("and not at all for the limits when those come while the glossary is read", async () => {
        await begin();
        const slowly = async <T>(work: Promise<T>): Promise<T> => {
          await wait(SECOND);
          return work;
        };
        status = () => slowly(world.capacity.status());
        const on = build({ snapshots: { get: (key) => slowly(snapshots.get(key)), put: (...file) => snapshots.put(...file) } });
        const sent = await finish(start(HELLO, { on }), 100);
        expect(sent).toMatchObject({ status: 200, tookMs: SECOND, record: { translation: { waitedMs: 0 } } });
      });

      it("no longer than a fifth of a shorter time limit", async () => {
        await begin();
        await takeEverything();
        const sent = await send(HELLO, { on: build({ translationLimits: { timeMs: 20_000 } }) });
        isTryAgain(sent);
        expect(sent.tookMs).toBe(3.5 * SECOND);
      });

      it("and the log says how long, and whose slot it was", async () => {
        await begin();
        const giveBack = await takeEverything();
        const running = start(HELLO);
        await pass(3 * SECOND);
        await giveBack();
        const sent = await finish(running);
        expect(sent).toMatchObject({ status: 200, record: { translation: { status: "success", waitedMs: 3 * SECOND } } });
        expect(asks).toEqual([{ model: "alpha", project: "bookshop", tokens: expect.any(Number), waitMs: ASKED }]);
      });

      it("and use the next model when the first has none, without waiting for it again", async () => {
        await begin({ pools: { alpha: { callsAtOnce: 4 } } });
        await takeEverything();
        // A moment later alpha could have a slot again, but the one that was given out must not lie idle.
        acquire = async (call) => {
          const answer = await world.capacity.acquireImmediate(call);
          if (call.model === "beta") vi.setSystemTime(Date.now() + 1);
          return answer;
        };
        const short = await send(WITH_FALLBACK);
        expect(short).toMatchObject({ status: 200, tookMs: ASKED_OF_TWO + 1, answer: { results: { "fr-FR": { modelsUsed: ["beta"] } } } });
        expect(asks.map(({ model, waitMs }) => [model, waitMs])).toEqual([
          ["alpha", ASKED_OF_TWO],
          ["beta", 500],
        ]);
        acquire = (call) => world.capacity.acquireImmediate(call);
        calls = [];
        const sentAt = Date.now();
        const long = await send({ ...WITH_FALLBACK, content: paragraphs(3), targetLocales: LOCALES });
        // What is left of the 10 seconds is for the others to wait for alpha.
        expect(long).toMatchObject({ status: 200, tookMs: ASKED, answer: { status: "success" } });
        expect(calls.map(({ model, at }) => [model, at - sentAt])).toEqual([
          ["beta", ASKED_OF_TWO],
          ...range(8).map(() => ["beta", ASKED]),
        ]);
      });

      it("of a model that a call can reach: a text gets five tries, so a sixth model gets none", async () => {
        const onlyHas = (model: string) => async (call: ImmediateCall) =>
          call.model === model ? world.capacity.acquireImmediate(call) : busyAfterWaiting(call);
        await begin();
        acquire = onlyHas("epsilon");
        const fifth = await send({ ...HELLO, project: "archive" });
        expect(fifth).toMatchObject({ status: 200, tookMs: 9 * SECOND, answer: { results: { "fr-FR": { modelsUsed: ["epsilon"] } } } });
        asks = [];
        acquire = onlyHas("zeta");
        const sixth = await send({ ...HELLO, project: "archive" });
        isTryAgain(sixth);
        expect([sixth.tookMs, sixth.answer.results]).toEqual([ASKED, undefined]);
        expect(asks.map(({ model }) => model)).toEqual(SIX_MODELS.slice(0, 5));
      });

      it("and keep time for five answers at most, however many models their locales have", async () => {
        await begin();
        acquire = busyAfterWaiting;
        const sent = await send({ ...HELLO, project: "archive", targetLocales: ["fr-FR", "pt-PT"] });
        isTryAgain(sent);
        expect(asks.map(({ model, waitMs }) => [model, waitMs])).toEqual(
          [7_500, 0, 500, 500, 500, 500].map((waitMs, index) => [SIX_MODELS[index], waitMs]),
        );
      });

      it("and no longer when the database is slow to give back their key", async () => {
        await begin();
        await takeEverything();
        const { promise: isBack, resolve: comesBack } = Promise.withResolvers<void>();
        const slow: SqlDatabase = {
          ...db,
          batch: (statements) => (asks.length > 0 ? isBack.then(() => db.batch(statements)) : db.batch(statements)),
        };
        const sent = await send(HELLO, { key: "slow", on: build({ db: slow }) });
        isTryAgain(sent);
        expect(sent.tookMs).toBe(ASKED);
        comesBack();
      });

      it("not at all when it can't end well, and then hear the real time to try again", async () => {
        await begin({ pools: { alpha: { requestsPerMinute: 8 } } });
        await (
          await takeEverything()
        )();
        await pass(20_300);
        const sent = await send(HELLO);
        isTryAgain(sent);
        expect(sent.tookMs).toBe(0);
        // Up to a whole second, or it would be too early.
        expect(sent.retryAfter).toBe("40");
        await pass(40 * SECOND);
        expect((await send(HELLO)).status).toBe(200);
      });
    });

    describe("wait for the model they prefer", () => {
      /** Lets a call to alpha through when `opensAt` says so, and any other at once. Counts the time that anybody waited for alpha. */
      function alphaOpens(opensAt: (askedAt: number) => number): { waitedMs: () => number } {
        const waits: [from: number, to: number][] = [];
        acquire = async (call) => {
          if (call.model !== "alpha") return world.capacity.acquireImmediate(call);
          const from = Date.now();
          const opens = opensAt(from);
          const isInTime = opens - from <= call.waitMs;
          await wait(isInTime ? opens - from : call.waitMs);
          waits.push([from, Date.now()]);
          return isInTime ? world.capacity.acquireImmediate({ ...call, waitMs: 0 }) : { granted: false, reason: "busy" };
        };
        const waitedMs = (): number => {
          let total = 0;
          let countedTo = 0;
          for (const [from, to] of waits.sort(([one], [other]) => one - other)) {
            total += Math.max(0, to - Math.max(from, countedTo));
            countedTo = Math.max(countedTo, to);
          }
          return total;
        };
        return { waitedMs };
      }

      it("10 seconds in total, over all locales, batches and retries, and then use the next one", async () => {
        await begin();
        const startedAt = Date.now();
        // One slot every 4 seconds.
        const last = { at: startedAt };
        const alpha = alphaOpens((askedAt) => {
          last.at = Math.max(last.at + 4 * SECOND, askedAt);
          return last.at;
        });
        provider = async (call) => {
          await wait(SECOND);
          if (call.model === "alpha" && calls.length % 2 === 1) throw providerError({ kind: "down", status: 502 });
          return call.reply();
        };
        const sent = await send({ ...WITH_FALLBACK, content: paragraphs(4), targetLocales: LOCALES });
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(alpha.waitedMs()).toBeGreaterThan(9 * SECOND);
        expect(alpha.waitedMs()).toBeLessThanOrEqual(FIRST_WAIT);
        const models = calls.map(({ model }) => model);
        expect(models.filter((model) => model === "alpha").length).toBeGreaterThan(1);
        expect(models.filter((model) => model === "beta").length).toBeGreaterThan(5);
      });

      it("and when several texts wait at the same time, that counts once", async () => {
        await begin();
        // Three texts wait 6 seconds side by side, and then one more call has to wait 3 seconds.
        const alpha = alphaOpens((askedAt) => askedAt + ([0, 6, 6, 6][asks.length - 1] ?? 3) * SECOND);
        provider = (call) => {
          if (calls.length === 2) throw providerError({ kind: "down", status: 502 });
          return call.reply();
        };
        const sent = await send({ ...WITH_FALLBACK, content: paragraphs(4) });
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(calls.map(({ model }) => model)).toEqual(range(5).map(() => "alpha"));
        expect(alpha.waitedMs()).toBe(9 * SECOND);
      });

      it("again and again without a next one: after the first call only the time limit counts", async () => {
        await begin();
        const alpha = alphaOpens((askedAt) => askedAt + 6 * SECOND);
        const sent = await send({ ...HELLO, content: paragraphs(12) });
        expect(sent).toMatchObject({ status: 200, tookMs: 24 * SECOND, answer: { status: "success" } });
        expect(alpha.waitedMs()).toBe(24 * SECOND);
      });
    });

    describe("use the next model after 10 seconds at the latest", () => {
      /** Every answer about alpha takes a minute, from the ask with this number on. Other models answer at once. */
      const silentAboutAlpha =
        (from: number, before: typeof acquire): typeof acquire =>
        async (call) => {
          if (call.model !== "alpha") return world.capacity.acquireImmediate(call);
          if (asks.length < from) return before(call);
          await wait(MINUTE);
          return world.capacity.acquireImmediate({ ...call, waitMs: 0 });
        };

      /** From then on, they get a slot of the first model right then or none. */
      const busyUntilHalfASecondIsLeft = async (call: ImmediateCall): Promise<CapacityAnswer> => {
        const answer = await busyAfterWaiting(call);
        await wait(ASKED - call.waitMs);
        return answer;
      };

      it.each<[when: string, before: () => typeof acquire, firstAt: number]>([
        ["when the coordinator goes silent after the first call", () => (call) => world.capacity.acquireImmediate(call), 0],
        ["when it goes silent after a first wait in vain", () => busyAfterWaiting, ASKED_OF_TWO],
        ["when it goes silent after the whole wait was used up", () => busyUntilHalfASecondIsLeft, ASKED],
      ])("%s", async (_, before, firstAt) => {
        await begin({ slots: 100 });
        acquire = silentAboutAlpha(2, before());
        const sentAt = Date.now();
        const sent = await send({ ...WITH_FALLBACK, content: paragraphs(6), targetLocales: LOCALES });
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" }, tookMs: FIRST_WAIT });
        expect(calls.map(({ at }) => at - sentAt)).toEqual([firstAt, ...range(17).map(() => FIRST_WAIT)]);
        expect(calls.slice(1).every(({ model }) => model === "beta")).toBe(true);
        // One for each of the request's four places. After that nobody asks a model whose time is used up.
        expect(asks.filter(({ model }) => model === "alpha")).toHaveLength(5);
        // The slots that came a minute later went back.
        await pass(MINUTE, SECOND);
        expect(released).toHaveLength(granted.length);
        expect((await world.capacity.status()).inUse.immediate).toBe(0);
      });

      it("but still use the first one whenever it has a slot right then, however often they asked", async () => {
        await begin({ slots: 100 });
        acquire = async (call) => {
          if (call.model !== "alpha") return world.capacity.acquireImmediate(call);
          if (asks.length === 1) return busyUntilHalfASecondIsLeft(call);
          // Each answer takes a moment, in all more than the half second that is left.
          await wait(200);
          return asks.length < 12 ? { granted: false, reason: "busy" } : world.capacity.acquireImmediate(call);
        };
        provider = async (call) => {
          await wait(100);
          return call.reply();
        };
        const sent = await finish(start({ ...WITH_FALLBACK, content: paragraphs(24) }), 100);
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" } });
        const models = calls.map(({ model }) => model);
        expect(models.filter((model) => model === "alpha").length).toBeGreaterThan(5);
        expect(models.filter((model) => model === "beta").length).toBeGreaterThan(5);
      });

      it.each([
        [9_999, 200],
        [10_001, 503],
      ])("and a first slot that they hear of after %i ms gets them %i, and never stays taken", async (after, status) => {
        await begin();
        acquire = async (call) => {
          const answer = await world.capacity.acquireImmediate(call);
          await wait(after);
          return answer;
        };
        const sentAt = Date.now();
        const sent = await finish(start(HELLO), 100);
        expect(sent.status).toBe(status);
        expect(sent.tookMs).toBeLessThanOrEqual(FIRST_WAIT);
        expect(calls).toHaveLength(status === 200 ? 1 : 0);
        for (const { at } of calls) expect(at - sentAt).toBeLessThanOrEqual(FIRST_WAIT);
        await pass(SECOND);
        expect(released).toHaveLength(1);
        expect(await world.capacity.status()).toMatchObject({ inUse: { immediate: 0 }, blocked: { immediate: 0 } });
      });
    });

    describe("hear when to try again", () => {
      /** Nobody gets a slot, and each model says how long that lasts, or nothing. */
      const closedFor =
        (seconds: Record<string, number | undefined>): typeof acquire =>
        async ({ model, waitMs }) => {
          const opens = seconds[model];
          if (opens === undefined) await wait(waitMs);
          return { granted: false, reason: "rate", ...(opens === undefined ? {} : { retryAfterMs: opens * SECOND }) };
        };

      it.each<[what: string, body: object, seconds: Record<string, number | undefined>, expected: number]>([
        ["the first of its models opens", WITH_FALLBACK, { alpha: 90, beta: 40.2 }, 41],
        ["5 seconds are over, for a model that doesn't say", WITH_FALLBACK, { alpha: 90 }, 5],
        [
          "the last of the locales has a model that opens",
          { ...HELLO, project: "archive", targetLocales: ["fr-FR", "pt-PT"] },
          { alpha: 90, beta: 80, gamma: 70, delta: 60, epsilon: 50, zeta: 75 },
          75,
        ],
      ])("%s", async (_, body, seconds, expected) => {
        await begin();
        acquire = closedFor(seconds);
        const sent = await send(body);
        isTryAgain(sent);
        expect(sent.answer).toMatchObject({ retryAfterSeconds: expected });
        expect(sent.answer).not.toHaveProperty("results");
      });

      it("a model that can never take the call doesn't count, nor one after it", async () => {
        await begin();
        acquire = async (call) =>
          call.model === "beta" ? { granted: false, reason: "too-large" } : closedFor({ alpha: 40, gamma: 20 })(call);
        const sent = await send({ ...HELLO, project: "archive" });
        isTryAgain(sent);
        expect(sent.retryAfter).toBe("40");
        expect(asks.map(({ model }) => model)).toEqual(["alpha", "beta"]);
      });

      const LONGER = "longer ".repeat(900).trim();
      const asCatalog = (content: string): object => ({ format: "catalog", content: Object.fromEntries(content.split("\n\n").entries()) });
      describe.each<[what: string, as: (content: string) => object]>([
        ["texts", (content) => ({ content })],
        ["messages", asCatalog],
      ])("by the size of each of the %s", (_, as) => {
        it("also when a smaller one got a slot after that", async () => {
          await begin();
          acquire = (call) =>
            call.tokens === asks[0]?.tokens
              ? closedFor({ alpha: 90 })(call)
              : wait((asks.length - 2) * 5 * SECOND).then(() => world.capacity.acquireImmediate({ ...call, tokens: 1 }));
          const sent = await send({ ...HELLO, ...as(`${LONGER}\n\n${paragraphs(3)}`) });
          // 90 seconds after it was told, which was at the start.
          expect(sent).toMatchObject({ status: 200, tookMs: 10 * SECOND, answer: { status: "partial", retryAfterSeconds: 80 } });
          expect(calls).toHaveLength(3);
          expect(asks.filter(({ tokens }) => tokens === asks[0]?.tokens)).toHaveLength(1);
        });

        it("also when a smaller one has to wait less", async () => {
          await begin();
          acquire = (call) => {
            if (asks.length === 1) return world.capacity.acquireImmediate({ ...call, tokens: 1 });
            return closedFor({ alpha: call.tokens === asks[1]?.tokens ? 90 : 60 })(call);
          };
          const sent = await send({ ...HELLO, ...as(`Hello ${"word ".repeat(900)}\n\n${LONGER}\n\n${paragraphs(1)}`) });
          expect(sent).toMatchObject({ status: 200, answer: { status: "partial", retryAfterSeconds: 90, usage: { calls: 1 } } });
          expect(asks).toHaveLength(3);
        });
      });

      it("a message by the call it is in, also when others have the same words", async () => {
        const words = (count: number): string => "word ".repeat(count).trim();
        const same = Object.fromEntries(range(8).map((index) => [`same${index}`, words(112)]));
        const body = { ...HELLO, project: "archive", content: { ...same, long: words(850), later: words(750) }, format: "catalog" };
        await begin();
        await send(body);
        const [first = 0, long = 0, later = 0] = asks.map(({ tokens }) => tokens);
        expect([first > long, long > later]).toEqual([true, true]);
        [calls, asks, granted, released] = [[], [], [], []];
        await begin();
        acquire = async (call) => {
          if (call.model !== "gamma") {
            if (call.tokens !== later) return world.capacity.acquireImmediate(call);
            await wait(SECOND);
            return closedFor({ alpha: 90, beta: 90 })(call);
          }
          if (call.tokens === later) return world.capacity.acquireImmediate(call);
          if (call.tokens >= long) return { granted: false, reason: "too-large" };
          // After "later" got its slot, or this no would count for it too.
          await wait(5 * SECOND);
          return closedFor({ gamma: 40 })(call);
        };
        // Core halves the first call until each of its messages is alone, and has no call left after the second message.
        provider = (call) => {
          if (call.model !== "gamma" && call.text.length > words(112).length)
            throw new OutputExhaustedError({ modelId: call.model, maxTokens: 1 });
          return call.reply();
        };
        const sent = await send(body);
        expect(sent.answer.results?.["fr-FR"]?.errors.map(({ code, segment }) => [segment, code])).toEqual([
          ...range(7).flatMap((index) => ["OUTPUT_TOO_LONG", "CAPACITY_UNAVAILABLE"].map((code) => [`same${index + 1}`, code])),
          ["long", "OUTPUT_TOO_LONG"],
        ]);
        // Gamma can never take the first call, which a repeat starts with. The others said 90 seconds after 1 and 2 seconds.
        expect(sent.answer.retryAfterSeconds).toBe(86);
      });

      it("also beside finished texts, and in a kept answer", async () => {
        await begin();
        const body = { ...HELLO, project: "archive", targetLocales: ["fr-FR", "pt-PT"] };
        acquire = (call) => (call.model === "zeta" ? closedFor({ zeta: 90 })(call) : world.capacity.acquireImmediate(call));
        const sent = await send(body, { key: "later" });
        expect(sent).toMatchObject({ status: 200, retryAfter: null, answer: { status: "partial", retryAfterSeconds: 90 } });
        const again = await send(body, { key: "later" });
        expect(again).toMatchObject({ status: 200, retryAfter: null, answer: { replayOf: sent.answer.requestId, retryAfterSeconds: 90 } });
        // Nothing to try again later.
        expect((await send(HELLO)).answer).not.toHaveProperty("retryAfterSeconds");
      });
    });

    describe("without a finished text, hear that they can send the same again", () => {
      const BOTH = { ...HELLO, project: "archive", targetLocales: ["pt-PT", "fr-FR"] };
      /** Only pt-PT gets no slot. */
      const exceptZeta = async (call: ImmediateCall): Promise<CapacityAnswer> =>
        call.model === "zeta" ? { granted: false, reason: "rate", retryAfterMs: 60_000 } : world.capacity.acquireImmediate(call);

      it("when the others only waited behind those that got none", async () => {
        await begin({ permitMs: 2 * SECOND });
        // The first permit is over before its call, and there is no other.
        acquire = async (call) => {
          if (asks.length > 1) return busyAfterWaiting(call);
          const answer = await world.capacity.acquireImmediate(call);
          vi.setSystemTime(Date.now() + 2 * SECOND);
          return answer;
        };
        const sent = await send({ ...HELLO, content: paragraphs(4), targetLocales: LOCALES }, { key: "unsent" });
        isTryAgain(sent);
        expect(LOCALES.map((locale) => codes(sent, locale))).toEqual(LOCALES.map(() => ["CAPACITY_UNAVAILABLE"]));
        // One for each of the request's four places, and then none for the eight texts behind them.
        expect(new Set(asks.map(({ waitMs }) => waitMs)).size).toBeLessThanOrEqual(4);
        expect(calls).toEqual([]);
        acquire = (call) => world.capacity.acquireImmediate(call);
        expect((await send({ ...HELLO, content: paragraphs(4), targetLocales: LOCALES }, { key: "unsent" })).status).toBe(200);
      });

      it("but not when time ran out for another reason, though nothing was sent", async () => {
        await begin();
        acquire = async (call) => {
          const answer = await exceptZeta(call);
          // It arrives when it is too late for a call.
          if (answer.granted) vi.setSystemTime(Date.now() + STOP_AT - 800);
          return answer;
        };
        const sent = await send(BOTH);
        isFailed(sent);
        expect([codes(sent, "pt-PT"), codes(sent, "fr-FR")]).toEqual([["CAPACITY_UNAVAILABLE"], ["DEADLINE_EXCEEDED"]]);
        // Without a text that got no slot, it is only the time.
        const late = await send(HELLO);
        expect(late).toMatchObject({ status: 504, retryAfter: null, answer: { code: "DEADLINE_EXCEEDED" } });
        expect(late.answer).not.toHaveProperty("retryAfterSeconds");
        expect(calls).toEqual([]);
      });

      it("but not when a message can never be translated, though nothing was sent", async () => {
        await begin();
        const giveBack = await takeEverything();
        const body = { ...HELLO, content: { good: "Hello", bad: "{broken" }, format: "catalog", messageSyntax: "icu" };
        const sent = await send(body, { key: "broken" });
        isFailed(sent);
        expect(sent.tookMs).toBe(ASKED);
        expect(sent.answer.results?.["fr-FR"]?.errors.map(({ code, segment }) => [segment, code])).toEqual([
          ["good", "CAPACITY_UNAVAILABLE"],
          ["bad", "INVALID_SOURCE_MESSAGE"],
        ]);
        expect(sent.record.translation).toMatchObject({ status: "failed", waitedMs: ASKED, usage: { calls: 0 } });
        expect([calls.length, asks.length]).toEqual([0, 1]);
        await giveBack();
        expect(await send(body, { key: "broken" })).toMatchObject({ status: 200, answer: { status: "partial" } });
      });

      it("but not when a text is too large for a minute of tokens, though nothing was sent", async () => {
        const content = `${"longer ".repeat(900).trim()}\n\n${paragraphs(1)}`;
        await begin();
        acquire = async ({ tokens }) =>
          tokens === asks[0]?.tokens ? { granted: false, reason: "too-large" } : { granted: false, reason: "rate", retryAfterMs: 50_000 };
        const sent = await send({ ...WITH_FALLBACK, content });
        isFailed(sent);
        expect(sent.answer.retryAfterSeconds).toBe(50);
        expect(sent.answer.results?.["fr-FR"]?.errors.map(({ code, segment }) => [segment, code])).toEqual([
          ["1", "SEGMENT_TOO_LARGE"],
          ["2", "CAPACITY_UNAVAILABLE"],
        ]);
        expect(calls).toEqual([]);
      });

      it("but not when the reply to a call was refused by a check, and the next call got no slot", async () => {
        await begin();
        acquire = onlyFirst(1);
        provider = (call) => call.reply().replace("{{name}}", "");
        const sent = await send({ ...HELLO, content: "Hello {{name}}" });
        isFailed(sent);
        expect(codes(sent)).toEqual(["PLACEHOLDER_MISMATCH", "CAPACITY_UNAVAILABLE"]);
        expect(sent.answer.usage).toMatchObject({ calls: 1 });
      });

      it("but not when a call to their next model failed", async () => {
        await begin();
        acquire = async (call) => {
          if (call.model === "beta" && asks.filter(({ model }) => model === "beta").length === 1)
            return world.capacity.acquireImmediate(call);
          return busyAfterWaiting(call);
        };
        provider = refuses({ status: 429, code: "rate_limit_error" });
        const sent = await send({ ...WITH_FALLBACK, targetLocales: LOCALES });
        isFailed(sent);
        expect(calls.map(({ model }) => model)).toEqual(["beta"]);
        expect(LOCALES.map((locale) => codes(sent, locale))).toEqual([
          ["PROVIDER_ERROR", "CAPACITY_UNAVAILABLE"],
          ["CAPACITY_UNAVAILABLE"],
          ["CAPACITY_UNAVAILABLE"],
        ]);
      });

      const lost = (): never => {
        throw new TypeError("fetch failed");
      };
      const refuses = (info: Omit<ProviderErrorInfo, "kind">) => (): never => {
        throw providerError({ kind: "busy", ...info });
      };
      it.each<[what: string, how: (call: Call) => Promise<string> | string, code: string]>([
        ["Anthropic's rate limit refused it", refuses({ status: 429, code: "rate_limit_error" }), "PROVIDER_ERROR"],
        ["Anthropic was overloaded", refuses({ status: 529, code: "overloaded_error" }), "PROVIDER_ERROR"],
        ["Workers AI had no capacity", refuses({ code: "3040" }), "PROVIDER_ERROR"],
        ["Workers AI's free use of the day was spent", refuses({ code: "3036" }), "PROVIDER_ERROR"],
        ["its answer broke off", refuses({ status: 200, code: "overloaded_error" }), "PROVIDER_ERROR"],
        ["the connection was lost", lost, "PROVIDER_ERROR"],
        ["it ran out of time", () => new Promise(() => undefined), "DEADLINE_EXCEEDED"],
      ])("but not once a call was sent, because it can have been paid: %s", async (_, how, code) => {
        await begin();
        acquire = exceptZeta;
        provider = how;
        const sent = await send(BOTH, { key: "sent" });
        isFailed(sent);
        expect(calls.length).toBeGreaterThan(0);
        expect([codes(sent, "pt-PT"), codes(sent, "fr-FR")]).toEqual([["CAPACITY_UNAVAILABLE"], [code]]);
        provider = (call) => call.reply();
        acquire = (call) => world.capacity.acquireImmediate(call);
        expect((await send(BOTH, { key: "sent" })).answer).toMatchObject({ status: "success" });
      });
    });

    describe("with only CAPACITY_UNAVAILABLE for a text know that it was never sent", () => {
      type Provider = (call: Call) => Promise<string> | string;
      const PARTS = "First part\n\nSecond part";
      const NO_SLOT = "CAPACITY_UNAVAILABLE";
      const down: Provider = () => {
        throw providerError({ kind: "down", status: 502 });
      };
      const tooLong: Provider = (call) => {
        throw new OutputExhaustedError({ modelId: call.model, maxTokens: 1 });
      };
      const rejected: Provider = (call) => call.reply().replaceAll("{{name}}", "");
      const answers: Provider = (call) => call.reply();
      /** Too long together, and then each part on its own. */
      const oneByOne =
        (part: Provider): Provider =>
        (call) =>
          /First[^]*Second/.test(call.text) ? tooLong(call) : part(call);
      /** One provider after another, the last one for every further call. */
      const inTurn =
        (...providers: Provider[]): Provider =>
        (call) =>
          (providers[Math.min(calls.length, providers.length) - 1] as Provider)(call);
      const noSlotAt =
        (model: string): typeof acquire =>
        (call) =>
          call.model === model ? busyAfterWaiting(call) : world.capacity.acquireImmediate(call);
      /** By locale and segment: the codes of its errors, and how many calls really carried it. Each word is only in that segment. */
      const told = ({ answer }: Sent, words: Record<string, string>): Record<string, Record<string, [string, number]>> =>
        Object.fromEntries(
          Object.entries(answer.results ?? {}).map(([locale, { errors }]) => [
            locale,
            Object.fromEntries(
              Object.entries(words).map(([segment, word]) => [
                segment,
                [
                  errors.flatMap((error) => (error.segment === segment ? [error.code] : [])).join(" + "),
                  calls.filter(({ target, text }) => target === locale && text.includes(word)).length,
                ],
              ]),
            ),
          ]),
        );

      interface Case {
        body?: object;
        acquire?: () => typeof acquire;
        provider: Provider;
        status: number;
        words?: Record<string, string>;
        expected: Record<string, Record<string, [string, number]>>;
      }
      const fr = (codesOfText: string, sentCalls: number): Case["expected"] => ({ "fr-FR": { 1: [codesOfText, sentCalls] } });
      const MESSAGES = { format: "catalog", messageSyntax: "icu" };
      const CASES: Record<string, Case> = {
        "sent and failed, then no slot": {
          acquire: () => onlyFirst(1),
          provider: down,
          status: 500,
          expected: fr(`PROVIDER_ERROR + ${NO_SLOT}`, 1),
        },
        "no slot, then the next model fails": {
          body: WITH_FALLBACK,
          acquire: () => noSlotAt("alpha"),
          provider: down,
          status: 500,
          expected: fr(`PROVIDER_ERROR + ${NO_SLOT}`, 2),
        },
        "no slot, then the next model's replies are rejected": {
          body: { ...WITH_FALLBACK, content: "Hello {{name}}" },
          acquire: () => noSlotAt("alpha"),
          provider: rejected,
          status: 500,
          expected: fr(`PLACEHOLDER_MISMATCH + ${NO_SLOT}`, 2),
        },
        "a timeout, then no slot": {
          acquire: () => onlyFirst(1),
          provider: () => {
            throw Object.assign(new Error("Too slow"), { name: "ProviderTimeoutError" });
          },
          status: 500,
          expected: fr(`PROVIDER_ERROR + ${NO_SLOT}`, 1),
        },
        "a broken reply, then no slot": {
          acquire: () => onlyFirst(1),
          provider: () => "",
          status: 500,
          expected: fr(`INCOMPLETE_REPLY + ${NO_SLOT}`, 1),
        },
        "a rejected reply, then no slot": {
          body: { ...HELLO, content: "Hello {{name}}" },
          acquire: () => onlyFirst(1),
          provider: rejected,
          status: 500,
          expected: fr(`PLACEHOLDER_MISMATCH + ${NO_SLOT}`, 1),
        },
        "a rejected reply, an error, then no slot": {
          body: { ...HELLO, content: "Hello {{name}}" },
          acquire: () => onlyFirst(2),
          provider: inTurn(rejected, down),
          status: 500,
          expected: fr(`PLACEHOLDER_MISMATCH + PROVIDER_ERROR + ${NO_SLOT}`, 2),
        },
        "an error that a later call made up for, whose reply is rejected, then no slot": {
          body: { ...HELLO, content: "Hello {{name}}" },
          acquire: () => onlyFirst(2),
          provider: inTurn(down, rejected),
          status: 500,
          expected: fr(`PLACEHOLDER_MISMATCH + ${NO_SLOT}`, 2),
        },
        "too long together, and a slot for only one part": {
          body: { ...HELLO, content: PARTS },
          acquire: () => onlyFirst(2),
          provider: oneByOne(answers),
          status: 200,
          words: { 1: "First", 2: "Second" },
          expected: { "fr-FR": { 1: ["", 2], 2: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1] } },
        },
        "too long together, and no slot for the first part, so none is asked for the second": {
          body: { ...HELLO, content: PARTS },
          acquire: () => onlyFirst(1),
          provider: oneByOne(answers),
          status: 500,
          words: { 1: "First", 2: "Second" },
          expected: { "fr-FR": { 1: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1], 2: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1] } },
        },
        "a part of a catalog, behind a message that can't be read": {
          body: { ...HELLO, ...MESSAGES, content: { broken: "{broken", a: "First part", b: "Second part" } },
          acquire: () => onlyFirst(2),
          provider: oneByOne(answers),
          status: 200,
          words: { broken: "{broken", a: "First", b: "Second" },
          expected: { "fr-FR": { broken: ["INVALID_SOURCE_MESSAGE", 0], a: ["", 2], b: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1] } },
        },
        "a part of a catalog, and the other part keeps its own reason": {
          body: { ...HELLO, format: "catalog", content: { a: "First {{name}}", b: "Second part" } },
          acquire: () => onlyFirst(2),
          provider: oneByOne(rejected),
          status: 500,
          words: { a: "First", b: "Second" },
          expected: { "fr-FR": { a: ["PLACEHOLDER_MISMATCH", 2], b: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1] } },
        },
        "one language sent, another one not, and the text has the same name": {
          body: { ...HELLO, targetLocales: ["fr-FR", "pt-PT"] },
          acquire: () => onlyFirst(1),
          provider: down,
          status: 500,
          expected: { ...fr(`PROVIDER_ERROR + ${NO_SLOT}`, 1), "pt-PT": { 1: [NO_SLOT, 0] } },
        },
        "three languages: one finished, one failed, one never sent": {
          body: { ...HELLO, project: "archive", targetLocales: ["fr-FR", "pt-PT", "de-DE"] },
          acquire: () => noSlotAt("zeta"),
          provider: (call) => (call.target === "de-DE" ? call.reply() : down(call)),
          status: 200,
          expected: { ...fr("PROVIDER_ERROR", 5), "pt-PT": { 1: [NO_SLOT, 0] }, "de-DE": { 1: ["", 1] } },
        },
        "no slot, then too long for the next model: no longer a 413": {
          body: { ...WITH_FALLBACK, content: PARTS },
          acquire: () => noSlotAt("alpha"),
          provider: tooLong,
          status: 500,
          words: { 1: "First", 2: "Second" },
          expected: { "fr-FR": { 1: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1], 2: [`OUTPUT_TOO_LONG + ${NO_SLOT}`, 1] } },
        },
        "always a slot, and too long: the 413 as before": {
          body: { ...WITH_FALLBACK, content: PARTS },
          provider: tooLong,
          status: 413,
          words: { 1: "First", 2: "Second" },
          expected: { "fr-FR": { 1: ["OUTPUT_TOO_LONG", 3], 2: ["OUTPUT_TOO_LONG", 1] } },
        },
        "always a slot, and an error that a later call made up for": {
          provider: inTurn(down, answers),
          status: 200,
          expected: fr("", 2),
        },
        "always a slot, and an error before a rejected reply": {
          body: { ...HELLO, content: "Hello {{name}}" },
          provider: inTurn(down, rejected),
          status: 500,
          expected: fr("PLACEHOLDER_MISMATCH", 3),
        },
        "always a slot, and an error right before time runs out": {
          provider: async (call) => {
            await wait(STOP_AT - 100);
            return down(call);
          },
          status: 504,
          expected: fr("DEADLINE_EXCEEDED", 1),
        },
      };

      it.each(Object.entries(CASES))("%s", async (_, { body = HELLO, acquire: slots, provider: how, status, words, expected }) => {
        await begin();
        if (slots) acquire = slots();
        provider = how;
        const sent = await send(body);
        expect(told(sent, words ?? { 1: "Hello" })).toEqual(expected);
        expect([sent.status, sent.retryAfter]).toEqual([status, null]);
        const texts = Object.values(expected).flatMap((locale) => Object.values(locale));
        for (const [found, count] of texts) if (found === NO_SLOT) expect(count).toBe(0);
        const isWaiting = texts.some(([found]) => found.includes(NO_SLOT));
        expect(sent.answer.retryAfterSeconds).toEqual(isWaiting ? expect.any(Number) : undefined);
      });

      it("nothing sent at all: only that code, and the 503", async () => {
        await begin();
        acquire = busyAfterWaiting;
        const refused = await send({ ...WITH_FALLBACK, content: PARTS, targetLocales: LOCALES });
        isTryAgain(refused);
        expect([refused.answer.results, calls.length]).toEqual([undefined, 0]);

        // The same with results: the first permit is over before its call.
        await begin({ permitMs: 2 * SECOND });
        asks = [];
        acquire = async (call) => {
          if (asks.length > 1) return busyAfterWaiting(call);
          const answer = await world.capacity.acquireImmediate(call);
          vi.setSystemTime(Date.now() + 2 * SECOND);
          return answer;
        };
        const late = await send({ ...HELLO, content: PARTS });
        isTryAgain(late);
        expect(told(late, { 1: "First", 2: "Second" })).toEqual({ "fr-FR": { 1: [NO_SLOT, 0], 2: [NO_SLOT, 0] } });
      });

      it("also when the provider refused the model for another text before this one was sent", async () => {
        await begin();
        acquire = noSlotAt("beta");
        provider = (call) => {
          throw new PermanentProviderError(SECRET_WORDS, { cause: new ModelUnavailableError(call.model) });
        };
        const sent = await send({ ...WITH_FALLBACK, content: paragraphs(8) });
        isFailed(sent);
        const words = Object.fromEntries(range(8).map((index) => [index + 1, `${index + 1} word`]));
        const found = Object.values(told(sent, words)["fr-FR"] ?? {}).map((text) => text.join(" "));
        expect(found).toHaveLength(8);
        expect(new Set(found)).toEqual(new Set([`PROVIDER_ERROR + ${NO_SLOT} 1`, `${NO_SLOT} 0`]));
      });

      const SENTENCE = "Your Basket opens every morning at nine.";
      it.each([
        ["a paragraph", { content: SENTENCE }, "1"],
        ["a message", { content: { a: SENTENCE }, format: "catalog" }, "a"],
      ])("and still see which glossary entry %s missed before that, if they may read it", async (_, content, segment) => {
        const details = ['"Basket" must be translated as "Panier"'];
        const errorsOf = ({ answer }: Sent) => answer.results?.["fr-FR"]?.errors.map(({ message: _message, ...error }) => error);
        await begin();
        for (const [slots, body, how, codesBefore] of [
          [onlyFirst(1), HELLO, answers, []],
          [noSlotAt("alpha"), WITH_FALLBACK, answers, []],
          [onlyFirst(1), HELLO, (call: Call) => call.reply().replace("fr-FR: ", ""), ["UNTRANSLATED"]],
        ] as [typeof acquire, object, Provider, string[]][]) {
          for (const as of [readerSecret, secret]) {
            asks = [];
            acquire = slots;
            provider = how;
            const sent = await send({ ...body, ...content }, { as });
            isFailed(sent);
            expect(errorsOf(sent)).toEqual([
              { code: "GLOSSARY_MISMATCH", segment, ...(as === readerSecret ? { details } : {}) },
              ...[...codesBefore, NO_SLOT].map((code) => ({ code, segment })),
            ]);
            if (as === secret) expect(JSON.stringify(sent.answer)).not.toContain("Panier");
          }
        }
      });
    });

    describe("wait for a later slot", () => {
      it("longer than one ask lasts, by asking again", async () => {
        await begin();
        acquire = (call) => (asks.length === 2 ? busyAfterWaiting(call) : world.capacity.acquireImmediate(call));
        const sent = await send({ ...HELLO, targetLocales: ["fr-FR", "pt-PT"] });
        expect(sent).toMatchObject({ status: 200, tookMs: 25 * SECOND, answer: { status: "success" } });
        // Every wait ends half a second before the last call may start, which is a second before calls are cut off.
        expect(asks.map(({ waitMs }) => waitMs)).toEqual([ASKED, 25 * SECOND, STOP_AT - 1_500 - 25 * SECOND]);
      });

      it("until a limit per minute opens, however late in their time that is", async () => {
        await begin({ pools: { alpha: { requestsPerMinute: 8 } } });
        for (const _ of range(7)) {
          const answer = await world.capacity.acquireImmediate({ model: "alpha", project: "other", tokens: 1, waitMs: 0 });
          if (answer.granted) await world.capacity.release(answer.permit);
        }
        await pass(25 * SECOND);
        // Its first call is the last of this minute. The next can start 35 s later.
        const sent = await send({ ...HELLO, targetLocales: ["fr-FR", "pt-PT"] });
        expect(sent).toMatchObject({ status: 200, tookMs: 35 * SECOND, answer: { status: "success" } });
        expect(asks.map(({ waitMs }) => waitMs)).toEqual([ASKED, 25 * SECOND, 25 * SECOND]);
      });
    });

    describe("keep what is finished", () => {
      it("when the rest gets no slot, and a retry with the same key doesn't pay for it again", async () => {
        await begin();
        acquire = onlyFirst(1);
        const body = { ...HELLO, targetLocales: ["fr-FR", "pt-PT"] };
        const sent = await send(body, { key: "order-1" });
        expect(sent).toMatchObject({ status: 200, retryAfter: null, answer: { status: "partial", retryAfterSeconds: 5 } });
        expect(sent.answer.results?.["fr-FR"]?.status).toBe("success");
        expect(sent.answer.results?.["pt-PT"]).toMatchObject({ status: "failed" });
        expect(codes(sent, "pt-PT")).toEqual(["CAPACITY_UNAVAILABLE"]);
        expect(sent.tookMs).toBeLessThanOrEqual(STOP_AT);
        expect(sent.record.translation).toMatchObject({ locales: { "fr-FR": [], "pt-PT": ["CAPACITY_UNAVAILABLE"] } });
        const again = await send(body, { key: "order-1" });
        expect(again.answer).toMatchObject({ replayOf: sent.answer.requestId, results: sent.answer.results });
        expect(calls).toHaveLength(1);
      });

      it("without asking for the calls that wait behind those that got none", async () => {
        await begin();
        acquire = onlyFirst(1);
        const sent = await send({ ...HELLO, content: paragraphs(12) });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial" } });
        expect(codes(sent)).toEqual(["CAPACITY_UNAVAILABLE"]);
        expect(sent.answer.results?.["fr-FR"]?.errors).toHaveLength(11);
        // The first call's, and then two for each of the request's four places, whose wait is longer than one ask.
        expect(asks).toHaveLength(9);

        // Also when the last no comes a moment after the last time to ask.
        asks = [];
        acquire = (call) => (asks.length === 1 ? world.capacity.acquireImmediate(call) : busyAMomentLater(call));
        expect(await finish(start({ ...HELLO, content: paragraphs(12) }), 100)).toMatchObject({ status: 200 });
        expect(asks).toHaveLength(9);
      });

      it("of a catalog too", async () => {
        await begin();
        acquire = onlyFirst(1);
        const content = Object.fromEntries(range(60).map((index) => [`key${index}`, index === 3 ? "{broken" : `Hello ${index}`]));
        const sent = await send({ ...HELLO, content, format: "catalog", messageSyntax: "icu" });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial" } });
        const errors = sent.answer.results?.["fr-FR"]?.errors ?? [];
        expect(errors).toContainEqual(expect.objectContaining({ code: "INVALID_SOURCE_MESSAGE", segment: "key3" }));
        expect(errors).toContainEqual(expect.objectContaining({ code: "CAPACITY_UNAVAILABLE", segment: "key59" }));
      });

      it("or hear that a retry pays again when nothing is, and the key is free", async () => {
        await begin();
        acquire = onlyFirst(1);
        provider = () => {
          throw providerError({ kind: "down", status: 503 });
        };
        const sent = await send(HELLO, { key: "order-2" });
        isFailed(sent);
        expect(sent.answer).toMatchObject({ status: "failed", results: { "fr-FR": { status: "failed" } }, usage: { calls: 1 } });
        expect(codes(sent)).toEqual(["PROVIDER_ERROR", "CAPACITY_UNAVAILABLE"]);

        provider = (call) => call.reply();
        acquire = (call) => world.capacity.acquireImmediate(call);
        const again = await send(HELLO, { key: "order-2" });
        expect(again).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(again.answer).not.toHaveProperty("replayOf");
        expect(calls).toHaveLength(2);
      });

      it("and send the same key again after they were turned away", async () => {
        await begin();
        const giveBack = await takeEverything();
        isTryAgain(await send(HELLO, { key: "order-3" }));
        await giveBack();
        const again = await send(HELLO, { key: "order-3" });
        expect(again).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(again.answer).not.toHaveProperty("replayOf");
      });

      it("and each text says its own reason when nothing is finished", async () => {
        await begin();
        // The locales' first calls, in order. The third gets no slot.
        acquire = onlyFirst(2);
        provider = async ({ target }) => {
          if (target === "fr-FR") throw new PermanentProviderError(SECRET_WORDS);
          await wait(MINUTE);
          throw new Error("too late");
        };
        const sent = await send({ ...HELLO, targetLocales: LOCALES });
        isFailed(sent);
        expect(codes(sent, "fr-FR")).toEqual(["PROVIDER_ERROR"]);
        expect(codes(sent, "pt-PT")).toEqual(["DEADLINE_EXCEEDED"]);
        expect(codes(sent, "de-DE")).toEqual(["CAPACITY_UNAVAILABLE"]);
        expect(sent.tookMs).toBeLessThanOrEqual(STOP_AT);
      });

      it("and a text whose turn never came says that time ran out", async () => {
        await begin();
        provider = async (call) => {
          if (!call.text.startsWith("1")) await wait(MINUTE);
          return call.reply();
        };
        const sent = await send({ ...HELLO, content: paragraphs(7) });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial" } });
        expect(calls).toHaveLength(5);
        expect(sent.answer.results?.["fr-FR"]?.errors.map(({ code, segment }) => [segment, code])).toEqual(
          ["2", "3", "4", "5", "6", "7"].map((segment) => [segment, "DEADLINE_EXCEEDED"]),
        );
      });
    });

    describe("leave no slot taken", () => {
      const inUse = async (): Promise<number> => (await world.capacity.status()).inUse.immediate;

      it("when they leave while they wait, also when a slot comes after that", async () => {
        await begin();
        const giveBack = await takeEverything();
        const caller = new AbortController();
        const running = start(HELLO, { signal: caller.signal, key: "left" });
        await pass(3 * SECOND);
        caller.abort();
        await settle();
        expect(running.sent).toMatchObject({ status: 499, tookMs: 3 * SECOND, record: { translation: { status: "cancelled" } } });
        expect(running.sent?.record.translation).toMatchObject({ waitedMs: 3 * SECOND, usage: { calls: 0 } });
        await giveBack();
        await pass(SECOND);
        expect(granted).toHaveLength(1);
        expect(await inUse()).toBe(0);
        expect(calls).toEqual([]);
        expect((await send(HELLO, { key: "left" })).status).toBe(200);
      });

      it("when they leave at the moment they get one, or right after it", async () => {
        await begin();
        provider = () => new Promise(() => undefined);
        const sentCalls = new Set<number>();
        for (let steps = 0; steps < 40; steps += 1) {
          const caller = new AbortController();
          const leave = async (): Promise<void> => {
            for (let step = 0; step < steps; step += 1) await Promise.resolve();
            caller.abort();
          };
          acquire = async (call) => {
            const answer = await world.capacity.acquireImmediate(call);
            void leave();
            return answer;
          };
          calls = [];
          const sent = await send(HELLO, { signal: caller.signal });
          expect(sent.status).toBe(499);
          expect([granted.length, await inUse()], `after ${steps} steps`).toEqual([steps + 1, 0]);
          sentCalls.add(calls.length);
        }
        // Early enough for no call, and late enough for one.
        expect([...sentCalls].sort()).toEqual([0, 1]);
      });

      it.each([
        ["they leave", 499],
        ["time runs out", 504],
      ])("when %s during calls whose model ignores the stop signal", async (what, status) => {
        await begin();
        provider = () => new Promise(() => undefined);
        const caller = new AbortController();
        const running = start({ ...HELLO, content: paragraphs(3), targetLocales: ["fr-FR", "pt-PT"] }, { signal: caller.signal });
        await pass(5 * SECOND);
        expect([calls.length, await inUse()]).toEqual([4, 4]);
        if (what === "they leave") caller.abort();
        expect((await finish(running)).status).toBe(status);
        await settle();
        expect(await inUse()).toBe(0);
      });

      it("when they leave during a long wait: every ask ends before their Worker does", async () => {
        await begin();
        acquire = onlyFirst(1);
        const caller = new AbortController();
        const running = start({ ...HELLO, targetLocales: ["fr-FR", "pt-PT"] }, { signal: caller.signal });
        await pass(SECOND);
        expect([calls.length, asks.length]).toEqual([1, 2]);
        caller.abort();
        await settle();
        expect(running.sent?.status).toBe(499);
        let isOver = false;
        void Promise.all(background).then(() => (isOver = true));
        // Workers stops what `waitUntil` got 30 seconds after the caller left.
        await pass(29 * SECOND);
        expect(isOver).toBe(true);
        expect(asks).toHaveLength(2);
      });

      it("when a call outlives its permit, and then nobody counts on that slot twice", async () => {
        await begin({ permitMs: 10 * SECOND });
        provider = async (call) => {
          if (calls.length === 1) await wait(MINUTE);
          return call.reply();
        };
        const sent = await send(HELLO);
        expect(sent).toMatchObject({ status: 200, record: { translation: { usage: { calls: 2 }, providerErrors: { timeout: 1 } } } });
        expect(sent.tookMs).toBeLessThan(11 * SECOND);
      });

      it("when a permit is over before its call, which then isn't sent", async () => {
        await begin({ permitMs: 2 * SECOND });
        acquire = async (call) => {
          const answer = await world.capacity.acquireImmediate(call);
          // On its way for as long as it lasts.
          vi.setSystemTime(Date.now() + 2 * SECOND);
          return answer;
        };
        const sent = await send(HELLO);
        isTryAgain(sent);
        expect(sent.answer.usage).toMatchObject({ calls: 0 });
        expect(calls).toEqual([]);
        expect(granted.length).toBeGreaterThan(0);
      });

      it("when a Worker's caller is gone: the way back goes on in the background", async () => {
        await begin();
        release = async (permit, last) => {
          await wait(2 * SECOND);
          return world.capacity.release(permit, last);
        };
        const sent = await send(HELLO);
        expect(sent).toMatchObject({ status: 200, tookMs: 0 });
        let isOver = false;
        const over = Promise.all(background).then(() => (isOver = true));
        await pass(SECOND);
        expect([isOver, await inUse()]).toEqual([false, 1]);
        await pass(SECOND);
        await over;
        expect(await inUse()).toBe(0);
      });
    });

    describe("when the coordinator fails", () => {
      const unreachable = () => Promise.reject(new Error("Durable Object is overloaded"));

      it("before a call, hear at once to try again, and nothing was sent", async () => {
        await begin();
        acquire = unreachable;
        const sent = await send({ ...WITH_FALLBACK, content: paragraphs(3), targetLocales: LOCALES }, { key: "down" });
        isTryAgain(sent);
        expect(sent).toMatchObject({ tookMs: 0, retryAfter: "5" });
        expect(sent.answer).not.toHaveProperty("results");
        expect([calls.length, asks.length]).toEqual([0, 2]);
        expect(sent.record.error).toContain("overloaded");
        acquire = (call) => world.capacity.acquireImmediate(call);
        expect((await send(HELLO, { key: "down" })).status).toBe(200);
      });

      it.each<[how: string, fails: () => Promise<never>, tookMs: number]>([
        ["fails", unreachable, 0],
        [
          "breaks",
          () => {
            throw new Error("overloaded");
          },
          0,
        ],
        ["is silent", () => new Promise(() => undefined), FIRST_WAIT],
      ])("and %s when asked for its limits, hear to try again within 10 seconds", async (_, fails, tookMs) => {
        await begin();
        status = fails;
        const sent = await send({ ...WITH_FALLBACK, targetLocales: LOCALES }, { key: "limits" });
        isTryAgain(sent);
        expect(sent).toMatchObject({ tookMs, retryAfter: "5" });
        expect(sent.record.error).toMatch(/overloaded|didn't answer in time/);
        expect([calls, asks]).toEqual([[], []]);
        status = () => world.capacity.status();
        expect((await send(HELLO, { key: "limits" })).status).toBe(200);
      });

      it("once, wait on as if nothing happened", async () => {
        await begin();
        status = () => (limitsRead === 1 ? unreachable() : world.capacity.status());
        const giveBack = await takeEverything();
        const running = start(HELLO);
        await pass(2 * SECOND);
        // A save that fails turns away everybody who waits.
        await world.whileSavingFails("before", () => giveBack().catch(() => undefined));
        await pass(SECOND);
        expect(running.sent).toBeUndefined();
        await giveBack();
        expect(await finish(running)).toMatchObject({ status: 200, tookMs: 3 * SECOND });
        expect(asks.map(({ waitMs }) => waitMs)).toEqual([ASKED, ASKED - 2 * SECOND]);
      });

      it("and says nothing, stop waiting, and give back a slot that comes much later", async () => {
        await begin();
        acquire = async (call) => {
          await wait(20 * SECOND);
          return world.capacity.acquireImmediate(call);
        };
        const sent = await send(HELLO);
        isTryAgain(sent);
        expect(sent.tookMs).toBe(FIRST_WAIT);
        expect(sent.record.error).toContain("didn't answer in time");
        await pass(10 * SECOND);
        expect([granted.length, released.length, calls.length]).toEqual([1, 1, 0]);
      });

      // The request stops waiting after 10 seconds, and the way to the object after 19.5.
      it.runIf(host.durableCapacity).each([13, 19.5, 25])(
        "and its answer comes after %i seconds, a slot in it goes back exactly once",
        async (seconds) => {
          await begin();
          let returned = 0;
          const slow = host.durableCapacity?.({
            getByName: () => ({
              ...world.capacity,
              async acquireImmediate(call) {
                const answer = await world.capacity.acquireImmediate(call);
                await wait(seconds * SECOND);
                return answer;
              },
              release(permit, last) {
                returned += 1;
                return world.capacity.release(permit, last);
              },
            }),
          }) as Capacity;
          acquire = (call) => slow.acquireImmediate(call);
          release = (permit, last) => slow.release(permit, last);
          const running = start(HELLO);
          await pass(2 * SECOND);
          expect((await world.capacity.status()).inUse.immediate).toBe(1);
          const sent = await finish(running);
          isTryAgain(sent);
          expect(sent.tookMs).toBe(FIRST_WAIT);
          await pass(20 * SECOND);
          expect(returned).toBe(1);
          expect(await world.capacity.status()).toMatchObject({ inUse: { immediate: 0 }, blocked: { immediate: 0 } });
          expect(calls).toEqual([]);
        },
      );

      it("between two calls, keep what is finished", async () => {
        await begin();
        acquire = (call) => (asks.length === 1 ? world.capacity.acquireImmediate(call) : unreachable());
        const sent = await send({ ...HELLO, targetLocales: ["fr-FR", "pt-PT"] });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial", usage: { calls: 1 } } });
        expect(codes(sent, "pt-PT")).toEqual(["CAPACITY_UNAVAILABLE"]);
      });

      it("after a call, get their answer, and the slot goes back a little later", async () => {
        await begin();
        release = (permit, last) => (released.length < 3 ? unreachable() : world.capacity.release(permit, last));
        const sent = await send(HELLO);
        expect(sent).toMatchObject({ status: 200, tookMs: 0 });
        expect((await world.capacity.status()).inUse.immediate).toBe(1);
        await pass(3 * SECOND);
        expect((await world.capacity.status()).inUse.immediate).toBe(0);
        expect(printed).not.toHaveBeenCalled();

        release = unreachable;
        expect((await send(HELLO)).status).toBe(200);
        await pass(3 * SECOND);
        expect(printed).toHaveBeenCalledOnce();
        expect(printed.mock.calls.flat().join()).toMatch(/slot .* stays taken until \d{4}-/);
      });
    });

    describe("when the limits have a mistake", () => {
      const ready = async (on = app, method = "GET") => {
        logged = [];
        const response = await on.fetch(new Request(`${ORIGIN}/ready`, { method }));
        return { status: response.status, text: await response.text(), error: logged[0]?.error };
      };
      const fine = Object.fromEntries(SIX_MODELS.map((model) => [model, {}]));
      const { beta: _, ...withoutBeta } = fine;
      type Pools = Record<string, unknown>;
      class SixtyAMinute {
        requestsPerMinute = 60;
      }

      it.each<[what: string, pools: Pools, problem: string]>([
        ["a model without a pool", withoutBeta, "beta is in no pool"],
        ["a model in two pools", { ...fine, both: { models: ["beta", "gamma"] } }, "beta is in two pools"],
        ["a limit that doesn't exist", { ...fine, beta: { requestPerMinute: 60 } }, "requestPerMinute is not a limit"],
        ["a limit that isn't set", { ...fine, beta: { requestsPerMinute: undefined } }, "requestsPerMinute must be a whole number"],
        // After each test nothing that was logged may hold these words.
        ["a secret set as a limit", { ...fine, beta: { requestsPerMinute: SECRET_WORDS } }, "requestsPerMinute must be a whole number"],
        // A Durable Object can't send these three as they are.
        ["a pool of a class", { ...fine, beta: new SixtyAMinute() }, "pool beta: must be a plain object"],
        ["models in a Set", { ...fine, beta: { models: new Set(["beta"]) } }, "pool beta: models must be a list"],
        ["a limit that is a function", { ...fine, beta: { requestsPerMinute: () => 60 } }, "requestsPerMinute must be a whole number"],
      ])("%s stops every request that could use the model, before a call is paid, and nothing else", async (what, pools, problem) => {
        world = await host.startCapacity({ pools: pools as CapacityLimits["pools"] });
        // Beta is only their second model.
        const sent = await send({ ...WITH_FALLBACK, targetLocales: LOCALES }, { key: "mistake" });
        expect(sent).toMatchObject({ status: 500, tookMs: 0, retryAfter: null, answer: { code: "MODEL_SETTINGS_INVALID" } });
        expect(sent.answer).not.toHaveProperty("retryAfterSeconds");
        expect(sent.answer.error).not.toMatch(/beta|pool/);
        expect(sent.record.error).toContain(problem);
        expect(sent.record.translation).toEqual({ code: "MODEL_SETTINGS_INVALID", waitedMs: 0 });
        expect([calls, asks], what).toEqual([[], []]);
        // The bookshop has only alpha.
        expect((await send(HELLO)).status).toBe(200);

        const { status, text, error } = await ready();
        expect([status, text]).toEqual([503, expect.not.stringMatching(/beta|pool/)]);
        expect(error).toContain(problem);
        expect((await app.fetch(new Request(`${ORIGIN}/health`))).status).toBe(200);

        await begin({ pools: { beta: { requestsPerMinute: 60 } } });
        expect(await ready()).toMatchObject({ status: 200 });
        expect((await send({ ...WITH_FALLBACK, targetLocales: LOCALES }, { key: "mistake" })).status).toBe(200);
      });

      it("a mistake in the last of six models counts too, though a text never gets that far", async () => {
        const { zeta: _zeta, ...withoutZeta } = fine;
        world = await host.startCapacity({ pools: withoutZeta });
        const sent = await send({ ...HELLO, project: "archive" });
        expect(sent).toMatchObject({ status: 500, answer: { code: "MODEL_SETTINGS_INVALID" } });
        expect(calls).toEqual([]);
      });

      it.each<[what: string, limits: object, problem: string]>([
        ["too few slots", { slots: 2 }, "slots is 2"],
        ["limits of a class", new SixtyAMinute(), "limits must be a plain object"],
        ["pools in a Map", { pools: new Map(Object.entries(fine)) }, "pools must be a plain object"],
      ])("one for the whole installation stops every request: %s", async (_, limits, problem) => {
        world = await host.startCapacity(limits);
        expect(await send(HELLO)).toMatchObject({ status: 500, answer: { code: "MODEL_SETTINGS_INVALID" } });
        expect(await ready()).toMatchObject({ status: 503, error: expect.stringContaining(problem) as string });
        expect([calls, asks]).toEqual([[], []]);
      });

      it("limits without a prototype have none", async () => {
        const bare = (values: object): object => Object.assign(Object.create(null) as object, values);
        world = await host.startCapacity(bare({ pools: bare({ ...fine, beta: bare({ requestsPerMinute: 60 }) }) }));
        expect(await ready()).toMatchObject({ status: 200 });
        expect(await send({ ...WITH_FALLBACK, targetLocales: LOCALES })).toMatchObject({ status: 200, answer: { status: "success" } });
      });

      it.each<[what: string, pools: Pools, expected: number]>([
        ["right", fine, 200],
        ["wrong", withoutBeta, 503],
      ])(
        "an app with %s limits says so without a model call or a slot, and HEAD gets the same without a body",
        async (_, pools, expected) => {
          world = await host.startCapacity({ pools: pools as CapacityLimits["pools"] });
          const [got, headed] = [await ready(), await ready(app, "HEAD")];
          expect([got.status, headed.status, headed.text]).toEqual([expected, expected, ""]);
          // The stacks below it differ.
          expect(headed.error?.split("\n")[0]).toBe(got.error?.split("\n")[0]);
          expect((await world.capacity.status()).inUse).toEqual({ immediate: 0, background: 0 });

          const read = limitsRead;
          const wrong = await app.fetch(new Request(`${ORIGIN}/ready`, { method: "POST" }));
          expect([wrong.status, wrong.headers.get("allow"), limitsRead]).toEqual([405, "GET, HEAD", read]);
          expect([calls, asks]).toEqual([[], []]);
        },
      );

      it("the log says everything that keeps an app from being ready, not only the limits", async () => {
        world = await host.startCapacity({ pools: withoutBeta as CapacityLimits["pools"] });
        const { status, text, error } = await ready(build({ admins: [""] }));
        expect([status, text]).toEqual([503, expect.not.stringMatching(/admins|beta|pool/)]);
        expect(error).toMatch(/^settings: Error: admins is empty/);
        expect(error).toMatch(/^capacity: Error: beta is in no pool/m);
      });

      it("an app isn't ready while it can't ask for them", async () => {
        await begin();
        status = () => Promise.reject(new Error("Durable Object is overloaded"));
        expect(await ready()).toMatchObject({ status: 503, error: expect.stringContaining("overloaded") as string });
      });

      it("a mistake that comes between the check and the first call stops that call too", async () => {
        await begin();
        acquire = async () => ({ granted: false, reason: "misconfigured" });
        const sent = await send({ ...WITH_FALLBACK, targetLocales: LOCALES });
        isTryAgain(sent);
        expect([sent.tookMs, calls.length]).toEqual([0, 0]);
      });

      // Right after a deploy the object can still be the version before, which counts by pool and says nothing about its limits.
      it.runIf(host.durableCapacity)("a coordinator that doesn't know models yet gets no call through", async () => {
        world = await host.startCapacity({});
        let returned = 0;
        const before = host.durableCapacity?.({
          getByName: () => ({
            ...world.capacity,
            async status() {
              const { limits: _limits, ...known } = await world.capacity.status();
              return known as CapacityStatus;
            },
            async acquireImmediate() {
              return { granted: true, permit: { id: "old", pool: "alpha", expiresAt: Date.now() + MINUTE } as unknown as Permit };
            },
            async release() {
              returned += 1;
              return true;
            },
          }),
        }) as Capacity;
        acquire = (call) => before.acquireImmediate(call);
        status = () => before.status();
        const sent = await send(WITH_FALLBACK);
        isTryAgain(sent);
        expect(sent.record.error).toContain("another version");
        expect(calls).toEqual([]);
        // Asked twice, as after every failure.
        expect(returned).toBe(2);
      });
    });

    describe("with models that share a limit", () => {
      const shared = (models: string[]): Partial<CapacityLimits> => {
        const others = SIX_MODELS.filter((model) => !models.includes(model));
        return { pools: { shared: { models, requestsPerMinute: 8 }, ...Object.fromEntries(others.map((model) => [model, {}])) } };
      };

      it("get no slot from a next model behind the same limit, but one from a model behind another", async () => {
        world = await host.startCapacity(shared(["alpha", "beta"]));
        await (
          await takeEverything()
        )();
        const sent = await send(WITH_FALLBACK);
        isTryAgain(sent);
        expect(sent).toMatchObject({ tookMs: 0, retryAfter: "60" });
        expect(asks.map(({ model }) => model)).toEqual(["alpha", "beta"]);

        world = await host.startCapacity(shared(["alpha", "gamma"]));
        await (
          await takeEverything()
        )();
        expect(await send(WITH_FALLBACK)).toMatchObject({ status: 200, answer: { results: { "fr-FR": { modelsUsed: ["beta"] } } } });
      });

      it("never pass it together, with jobs and next models at once", async () => {
        world = await host.startCapacity(shared(["alpha", "beta"]));
        const jobs = endlessBackground();
        const startedAt = Date.now();
        provider = (call) => {
          if (call.model === "alpha") throw new PermanentProviderError(SECRET_WORDS, { cause: new ModelUnavailableError(call.model) });
          return call.reply();
        };
        const crowd = range(4).map(() => start({ ...WITH_FALLBACK, content: paragraphs(2) }));
        const answers: Sent[] = [];
        for (const running of crowd) answers.push(await finish(running, SECOND));
        expect(Date.now() - startedAt).toBeLessThan(59 * SECOND);
        expect(new Set(calls.map(({ model }) => model))).toEqual(new Set(["alpha", "beta"]));
        expect(calls.length + jobs.started).toBeLessThanOrEqual(8);
        for (const sent of answers) if (sent.status === 503) isTryAgain(sent);
      });
    });

    describe("for a call larger than a minute of tokens", () => {
      /** The tokens of each call of `body`, in order. */
      async function sizesOf(body: object): Promise<number[]> {
        await begin();
        await send(body);
        const sizes = asks.map(({ tokens }) => tokens);
        [calls, asks, granted, released] = [[], [], [], []];
        return sizes;
      }

      it("hear at once that it is too large, and it never goes to another model because of that", async () => {
        const [size = 0] = await sizesOf(WITH_FALLBACK);
        await begin({ pools: { alpha: { tokensPerMinute: size - 1 } } });
        const sent = await send({ ...WITH_FALLBACK, targetLocales: LOCALES }, { key: "large" });
        expect(sent).toMatchObject({ status: 413, tookMs: 0, retryAfter: null, answer: { code: "REQUEST_TOO_LARGE" } });
        expect(sent.record.translation).toEqual({ code: "REQUEST_TOO_LARGE", waitedMs: 0 });
        expect(calls).toEqual([]);
        expect(asks.map(({ model }) => model)).toEqual(["alpha"]);
        await begin();
        expect((await send({ ...WITH_FALLBACK, targetLocales: LOCALES }, { key: "large" })).status).toBe(200);
      });

      it("and each text says its own reason when another can never be translated", async () => {
        const content = { good: "Hello", bad: "{broken" };
        const body = { ...HELLO, content, format: "catalog", messageSyntax: "icu", targetLocales: LOCALES };
        const [size = 0] = await sizesOf(body);
        await begin({ pools: { alpha: { tokensPerMinute: size - 1 } } });
        const sent = await send(body);
        expect(sent).toMatchObject({
          status: 500,
          tookMs: 0,
          retryAfter: null,
          answer: { code: "TRANSLATION_FAILED", usage: { calls: 0 } },
        });
        expect(sent.answer).not.toHaveProperty("retryAfterSeconds");
        for (const locale of LOCALES)
          expect(sent.answer.results?.[locale]?.errors.map(({ code, segment }) => [segment, code])).toEqual([
            ["good", "SEGMENT_TOO_LARGE"],
            ["bad", "INVALID_SOURCE_MESSAGE"],
          ]);
        expect([calls.length, asks.length]).toEqual([0, 1]);
      });

      it("get the texts that fit, and hear which one doesn't", async () => {
        const content = `${"longer ".repeat(900).trim()}\n\n${paragraphs(1)}`;
        const [large = 0, small = 0] = await sizesOf({ ...HELLO, content });
        expect(large).toBeGreaterThan(small);
        await begin({ pools: { alpha: { tokensPerMinute: large - 1 } } });
        const sent = await send({ ...WITH_FALLBACK, content });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial", usage: { calls: 1 } } });
        expect(sent.answer).not.toHaveProperty("retryAfterSeconds");
        expect(sent.answer.results?.["fr-FR"]?.errors).toEqual([expect.objectContaining({ code: "SEGMENT_TOO_LARGE", segment: "1" })]);
        expect(sent.tookMs).toBeLessThan(2 * SECOND);
        expect(asks.map(({ model }) => model)).toEqual(["alpha", "alpha"]);
      });

      it.each([
        ["smaller", ["longer", "longest"]],
        ["larger", ["longest", "longer"]],
      ])("never go to another model, also when two of them hear it at once, the %s first", async (_, words) => {
        await begin();
        const { promise: bothAsked, resolve } = Promise.withResolvers<void>();
        acquire = async (call) => {
          if (asks.length === 1 || call.model === "beta") return world.capacity.acquireImmediate(call);
          if (asks.length === 3) resolve();
          await bothAsked;
          return { granted: false, reason: "too-large" };
        };
        const large = words.map((word) => `${word} `.repeat(900).trim()).join("\n\n");
        const sent = await send({ ...WITH_FALLBACK, content: `${paragraphs(1)}\n\n${large}` });
        expect(calls.map(({ model }) => model)).toEqual(["alpha"]);
        expect(asks.map(({ model }) => model)).toEqual(["alpha", "alpha", "alpha"]);
        expect(codes(sent)).toEqual(["SEGMENT_TOO_LARGE"]);
      });

      it("are told to try again when it is only too large for a later model, and the first can take it later", async () => {
        const [size = 0] = await sizesOf(WITH_FALLBACK);
        await begin({ pools: { alpha: { callsAtOnce: 4 }, beta: { tokensPerMinute: size - 1 } } });
        await takeEverything();
        isTryAgain(await send(WITH_FALLBACK));

        // The same after a first call.
        [asks, granted, released] = [[], [], []];
        acquire = (call) => {
          if (asks.length === 1) return world.capacity.acquireImmediate({ ...call, model: "gamma" });
          return call.model === "alpha" ? busyAfterWaiting(call) : Promise.resolve({ granted: false, reason: "too-large" });
        };
        await begin();
        const sent = await send({ ...WITH_FALLBACK, targetLocales: ["fr-FR", "pt-PT"] });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial" } });
        expect(codes(sent, "pt-PT")).toEqual(["CAPACITY_UNAVAILABLE"]);
      });

      it("hear why the first model failed when the text is only too large for the next", async () => {
        const [size = 0] = await sizesOf(WITH_FALLBACK);
        await begin({ pools: { beta: { tokensPerMinute: size - 1 } } });
        provider = () => {
          throw providerError({ kind: "down", status: 502 });
        };
        const sent = await send(WITH_FALLBACK);
        expect(sent).toMatchObject({ status: 500, answer: { code: "TRANSLATION_FAILED" } });
        expect(sent.answer).not.toHaveProperty("retryAfterSeconds");
        expect(codes(sent)).toEqual(["PROVIDER_ERROR"]);
        expect(calls.map(({ model }) => model)).toEqual(["alpha", "alpha"]);
      });

      it("hear that for each message, also when another call has the same words and other hints", async () => {
        await begin();
        const keys = range(50).map((index) => `m${index}`);
        acquire = async (call) => {
          if (call.model === "alpha" && asks.length === 1) return world.capacity.acquireImmediate(call);
          if (call.model === "alpha") return { granted: false, reason: "rate", retryAfterMs: 60_000 };
          await wait(3 * SECOND);
          return { granted: false, reason: "too-large" };
        };
        provider = async () => {
          await wait(SECOND);
          throw new PermanentProviderError(SECRET_WORDS, { cause: new ModelUnavailableError("alpha") });
        };
        const sent = await send({
          ...WITH_FALLBACK,
          format: "catalog",
          content: Object.fromEntries(keys.map((key) => [key, "Hello"])),
          context: { hints: Object.fromEntries(keys.map((key, index) => [key, index < 25 ? "A greeting" : "On a button"])) },
        });
        expect(calls).toHaveLength(1);
        expect(sent.answer.results?.["fr-FR"]?.errors.map(({ code }) => code)).toEqual(
          range(50).map((index) => (index < 25 ? "PROVIDER_ERROR" : "CAPACITY_UNAVAILABLE")),
        );
      });
    });

    describe("tell the coordinator", () => {
      it("before every call, retries and other models included, and what each really used", async () => {
        await begin();
        provider = (call) => {
          if (call.model === "alpha") throw calls.length === 1 ? providerError({ kind: "down", status: 502 }) : new Error("Lost");
          return call.reply({ inputTokens: 3_000, outputTokens: 700 });
        };
        expect((await send(WITH_FALLBACK)).status).toBe(200);
        expect(calls.map(({ model }) => model)).toEqual(["alpha", "alpha", "beta"]);
        expect(asks.map(({ model }) => model)).toEqual(["alpha", "alpha", "beta"]);
        expect(new Set(released.map(({ id }) => id)).size).toBe(3);
        expect(released[2]?.last).toMatchObject({ tokens: 3_700 });
      });

      it("how long the provider wants everybody to wait, and hear it from then on, however long it is", async () => {
        await begin();
        provider = () => {
          throw providerError({ kind: "busy", status: 429, retryAfterMs: 7_200_000 });
        };
        const first = await send(HELLO);
        isFailed(first);
        expect(first.answer).toMatchObject({ status: "failed", usage: { calls: 1 } });
        expect(first.answer.retryAfterSeconds).toBeGreaterThan(7_190);
        const second = await send(HELLO);
        isTryAgain(second);
        expect(second.answer).not.toHaveProperty("results");
        expect(second.tookMs).toBe(0);
        expect(Number(second.retryAfter)).toBeGreaterThan(7_190);
        expect(calls).toHaveLength(1);
      });

      it("in two requests for each call, however many there are, and one more to check the limits", async () => {
        await begin();
        await send({ ...HELLO, content: paragraphs(5), targetLocales: LOCALES });
        expect([calls.length, asks.length, released.length, limitsRead]).toEqual([15, 15, 15, 1]);
      });
    });

    describe("without shared capacity get what they always got", () => {
      const down = (): never => {
        throw providerError({ kind: "down", status: 503 });
      };
      const limited = (): never => {
        throw providerError({ kind: "busy", status: 429, code: "rate_limit_error", retryAfterMs: 30_000 });
      };
      const CASES: Record<string, { body: object; provider?: (call: Call) => string | Promise<string> }> = {
        "a translation": { body: { ...HELLO, content: paragraphs(3), targetLocales: LOCALES } },
        "the next model": { body: WITH_FALLBACK, provider: (call) => (call.model === "alpha" ? down() : call.reply()) },
        "a part": { body: { ...HELLO, targetLocales: LOCALES }, provider: (call) => (call.target === "pt-PT" ? down() : call.reply()) },
        "a rate limit": { body: { ...HELLO, targetLocales: LOCALES }, provider: limited },
        "a rate limit until time runs out": { body: { ...HELLO, content: paragraphs(12) }, provider: limited },
        "no capacity at Workers AI": {
          body: WITH_FALLBACK,
          provider: () => {
            throw providerError({ kind: "busy", code: "3040" });
          },
        },
        "a failure": { body: WITH_FALLBACK, provider: down },
        "a call that never ends": { body: { ...HELLO, content: paragraphs(6) }, provider: () => new Promise(() => undefined) },
        "a refusal": { body: { ...HELLO, targetLocales: ["xx-XX"] } },
      };

      it.each(Object.entries(CASES))("%s", async (what, { body, provider: how }) => {
        await begin();
        vi.spyOn(Math, "random").mockReturnValue(0);
        if (how) provider = how;
        const startedAt = Date.now();
        capacityIsOn = false;
        const { answer, record, ...sent } = await send(body, { on: build(), key: what.replaceAll(" ", "-") }).finally(
          () => (capacityIsOn = true),
        );
        const { requestId: _own, ...result } = answer;
        const seen = {
          ...sent,
          answer: result,
          translation: record.translation,
          error: record.error,
          calls: calls.map(({ model, target, text, at }) => [at - startedAt, model, target, text.slice(0, 7)]),
        };
        expect(JSON.parse(JSON.stringify(seen).replace(/word( word)+/g, "words"))).toEqual(recorded[what as keyof typeof recorded]);
        expect(asks).toEqual([]);
      });
    });

    it("need no new setting for an app that only has glossaries", async () => {
      await begin();
      const glossaries = host.createConstellation({
        db,
        snapshots,
        admins: [ADMIN],
        identity: async () => ({ email: ADMIN }),
        log: () => {},
      });
      expect((await glossaries.fetch(new Request(`${ORIGIN}/ready`))).status).toBe(200);
      expect((await glossaries.fetch(new Request(`${ORIGIN}/api/overview`))).status).toBe(200);
      const headers = { ...JSON_BODY, authorization: `Bearer ${secret}` };
      const refused = await glossaries.fetch(
        new Request(`${ORIGIN}/api/v1/translate`, { method: "POST", headers, body: JSON.stringify(HELLO) }),
      );
      expect([refused.status, await refused.json()]).toEqual([501, expect.objectContaining({ code: "TRANSLATION_OFF" })]);
    });

    describe("get the same as without shared capacity", () => {
      it("at most four calls at once, one locale after another", async () => {
        await begin();
        const body = { ...HELLO, content: paragraphs(3), targetLocales: LOCALES };
        provider = async (call) => {
          await wait(SECOND);
          return call.reply();
        };
        const shared = await send(body);
        const order = calls.map(({ target, text }) => `${target} ${text[0]}`);
        expect(mostInFlight).toBe(4);
        calls = [];
        capacityIsOn = false;
        const alone = await send(body, { on: build() });
        capacityIsOn = true;
        expect(calls.map(({ target, text }) => `${target} ${text[0]}`)).toEqual(order);
        const { requestId: _one, ...answer } = shared.answer;
        const { requestId: _other, ...same } = alone.answer;
        expect(answer).toEqual(same);
        expect(alone.record.translation).not.toHaveProperty("waitedMs");
      });

      it("without a slot, for what needs no call", async () => {
        await begin();
        capacityIsOn = false;
        // Kept by an app that shares nothing yet.
        const first = await send(HELLO, { key: "kept", on: build() });
        capacityIsOn = true;
        await takeEverything();
        const again = await send(HELLO, { key: "kept" });
        expect(again).toMatchObject({
          status: 200,
          tookMs: 0,
          answer: { replayOf: first.answer.requestId, results: first.answer.results },
        });
        expect(await send({ ...HELLO, content: "" })).toMatchObject({ status: 400, tookMs: 0 });
        expect(await send({ ...HELLO, targetLocales: ["xx-XX"] })).toMatchObject({ tookMs: 0, answer: { code: expect.any(String) } });
        expect([asks, limitsRead]).toEqual([[], 0]);
      });

      it("when the first model isn't there any more", async () => {
        await begin();
        provider = (call) => {
          if (call.model === "alpha") throw new PermanentProviderError(SECRET_WORDS, { cause: new ModelUnavailableError("alpha") });
          return call.reply();
        };
        expect(await send(WITH_FALLBACK)).toMatchObject({ status: 200, answer: { results: { "fr-FR": { modelsUsed: ["beta"] } } } });
      });
    });
  });
}
