// Attacks on the permits of translation requests. Web APIs only: runs on Node (SQLite) and in workerd (Durable Object).
import {
  ModelUnavailableError,
  PermanentProviderError,
  type ProviderErrorInfo,
  type ProviderResponseInfo,
} from "@cloudflare/polystella-core";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Capacity, CapacityAnswer, CapacityLimits, ImmediateCall, Permit } from "../../src/capacity/capacity.js";
import type { Entity } from "../../src/index.js";
import type { Constellation, ConstellationOptions } from "../../src/server/index.js";
import { asSeenNow, previewing, randomFrom, readingEverything, type EverythingAnswer } from "../fixtures.js";
import type { CapacityWorld } from "./capacity.js";
import type { TranslateCapacityHost } from "./translate-capacity.js";

interface Call {
  model: string;
  target: string;
  system: string;
  prompt: string;
  text: string;
  at: number;
  reply(used?: ProviderResponseInfo): string;
}
interface Answer {
  requestId: string;
  replayOf?: string;
  status?: string;
  code?: string;
  results?: Record<string, { status: string; errors: { code: string; segment?: string }[] }>;
  usage?: { calls: number };
  retryAfterSeconds?: number;
}
interface Logged {
  requestId: string;
  translation?: Record<string, unknown> & { waitedMs?: number };
}
interface Sent {
  status: number;
  answer: Answer;
  retryAfter: string | null;
  tookMs: number;
  answeredAt: number;
  record: Logged;
}
interface Running {
  sent?: Sent;
  sentAt: number;
}

const ORIGIN = "https://constellation.test";
const ADMIN = "inger@example.com";
const JSON_BODY = { "content-type": "application/json" };
const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const DAY = 86_400_000;
const LOCALES = ["fr-FR", "pt-PT", "de-DE"];
const FIRST_WAIT = 10 * SECOND;
/** How long it asks for a slot: the last half second is for the answer. */
const ASKED = 9.5 * SECOND;
const STOP_AT = 45 * SECOND;
const HELLO = { project: "bookshop", content: "Hello", targetLocales: ["fr-FR"] };
/** Chain alpha, beta. */
const LIBRARY = { ...HELLO, project: "library" };
/** Chain alpha, beta, gamma. */
const GALLERY = { ...HELLO, project: "gallery" };
const FIVE_MODELS = ["alpha", "beta", "gamma", "delta", "epsilon"];
/** Chain of all five, and of the first four for pt-PT. */
const MUSEUM = { ...HELLO, project: "museum" };
/** fr-FR uses alpha, pt-PT uses beta. */
const ATLAS = { ...HELLO, project: "atlas", targetLocales: ["fr-FR", "pt-PT"] };
const SECRET_WORDS = "PROVIDER-WORDS account 1234";

const paragraphs = (count: number, tag = ""): string =>
  Array.from({ length: count }, (_, index) => `${tag}${index + 1} ${"word ".repeat(900).trim()}`).join("\n\n");
const range = (count: number): number[] => Array.from({ length: count }, (_, index) => index);
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const providerError = (info: ProviderErrorInfo): Error => Object.assign(new Error(SECRET_WORDS), { providerError: info });
const never = <T>(): Promise<T> => new Promise<T>(() => undefined);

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

export function defineTranslateCapacityAttacks(host: TranslateCapacityHost, where: string, seeds: number): void {
  describe(`attacks on translation permits ${where}`, { timeout: 120_000 }, () => {
    const { setTimeout: realTimeout } = globalThis;
    let storage: ReturnType<TranslateCapacityHost["storage"]>;
    let secret: string;
    let world: CapacityWorld;
    let app: Constellation;
    let provider: (call: Call) => string | Promise<string>;
    let calls: Call[];
    let logged: Logged[];
    let background: Promise<unknown>[];
    let asks: ImmediateCall[];
    let granted: (Permit & { tokens: number; at: number })[];
    let released: Set<string>;
    let acquire: (call: ImmediateCall) => Promise<CapacityAnswer>;
    let release: Capacity["release"];
    let status: Capacity["status"];
    let inFlight: Map<Call, true>;
    let everyStep: (() => Promise<void> | void)[];
    let capacityIsOn = false;
    let busy = 0;

    const whileBusy = <T>(work: Promise<T>): Promise<T> => {
      busy += 1;
      return work.finally(() => (busy -= 1));
    };
    const unused = () => Promise.reject(new Error("a request has no use for this"));
    const capacity: Capacity = {
      async acquireImmediate(call) {
        asks.push(call);
        const answer = await acquire(call);
        if (answer.granted) granted.push({ ...answer.permit, tokens: call.tokens, at: Date.now() });
        return answer;
      },
      release(permit, last) {
        released.add(permit.id);
        return release(permit, last);
      },
      acquireBackground: unused,
      leave: unused,
      renew: unused,
      pause: unused,
      resume: unused,
      status: () => status(),
    };

    const build = (options: Partial<ConstellationOptions> = {}): Constellation =>
      readingEverything(previewing(host.createConstellation))({
        db: {
          all: (sql, params) => whileBusy(storage.db.all(sql, params)),
          batch: (statements) => whileBusy(storage.db.batch(statements)),
        },
        snapshots: storage.snapshots,
        admins: [ADMIN],
        identity: async () => ({ email: ADMIN }),
        models: { available: FIVE_MODELS.map((id) => ({ id })) },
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
              system,
              prompt,
              text: texts.join(" "),
              at: Date.now(),
              reply(used = { inputTokens: 100, outputTokens: 10 }) {
                onResponse?.(used);
                return texts.map((text, index) => `@@${parts[2 * index]}@@\n${target}: ${text}\n`).join("\n");
              },
            };
            calls.push(call);
            if (signal?.aborted) return never<string>();
            inFlight.set(call, true);
            const over = (): void => void inFlight.delete(call);
            signal?.addEventListener("abort", over, { once: true });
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

    async function admin(path: string, body: unknown): Promise<unknown> {
      const response = await app.fetch(new Request(`${ORIGIN}${path}`, { method: "POST", headers: JSON_BODY, body: JSON.stringify(body) }));
      const answer = (await response.json()) as { error?: string };
      expect(response.status, answer.error).toBe(200);
      return answer;
    }

    async function settle(): Promise<void> {
      for (let quiet = 0; quiet < 3; quiet = busy === 0 ? quiet + 1 : 0) {
        await new Promise((resume) => realTimeout(resume, 0));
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

    function start(body: object, { key, on = app, signal }: { key?: string; on?: Constellation; signal?: AbortSignal } = {}): Running {
      const running: Running = { sentAt: Date.now() };
      const headers = { ...JSON_BODY, authorization: `Bearer ${secret}`, ...(key === undefined ? {} : { "idempotency-key": key }) };
      const request = new Request(`${ORIGIN}/api/v1/translate`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
      void on.fetch(request).then(async (response) => {
        const answeredAt = Date.now();
        const answer = (await response.json()) as Answer;
        const record = logged.find(({ requestId }) => requestId === response.headers.get("x-request-id")) as Logged;
        running.sent = {
          status: response.status,
          answer,
          retryAfter: response.headers.get("retry-after"),
          tookMs: answeredAt - running.sentAt,
          answeredAt,
          record,
        };
      });
      return running;
    }
    async function finish(running: Running, step = 500): Promise<Sent> {
      await settle();
      for (let steps = 0; !running.sent; steps += 1) {
        if (steps * step > 5 * MINUTE) throw new Error("no answer");
        await pass(step, step);
      }
      return running.sent;
    }
    const send = (...request: Parameters<typeof start>): Promise<Sent> => finish(start(...request));

    /** As soon as one model has a pool, each of them needs one. */
    const begin = async ({ pools, ...limits }: Partial<CapacityLimits> = {}): Promise<void> => {
      const isIn = (model: string): boolean => Object.values(pools ?? {}).some(({ models }) => models?.includes(model));
      const others = Object.fromEntries(FIVE_MODELS.flatMap((model) => (isIn(model) ? [] : [[model, {}]])));
      world = await host.startCapacity(pools ? { ...limits, pools: { ...others, ...pools } } : limits);
    };
    async function takeEverything({ model = "alpha", tokens = 1 } = {}): Promise<() => Promise<void>> {
      const people: Permit[] = [];
      for (let job = 0; ; job += 1) {
        const call = { model, project: "other", tokens, jobId: `other-${model}-${job}`, locale: "pt-PT" };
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
    /** The provider of `model` asked everybody to wait. */
    async function providerAsksToWait(model: string, retryAfterMs: number): Promise<void> {
      const answer = await world.capacity.acquireImmediate({ model, project: "other", tokens: 1, waitMs: 0 });
      if (!answer.granted) throw new Error("no permit to report with");
      await world.capacity.release(answer.permit, { retryAfterMs });
    }
    const busyAfterWaiting = async ({ waitMs }: ImmediateCall): Promise<CapacityAnswer> => {
      await wait(waitMs);
      return { granted: false, reason: "busy" };
    };
    const onlyFirst =
      (count: number): typeof acquire =>
      (call) =>
        asks.length <= count ? world.capacity.acquireImmediate(call) : busyAfterWaiting(call);
    const codes = ({ answer }: Sent, locale = "fr-FR"): string[] => [...new Set(answer.results?.[locale]?.errors.map(({ code }) => code))];
    const inUse = async (): Promise<number> => (await world.capacity.status()).inUse.immediate;
    const reset = (): void => {
      [calls, asks, granted, released] = [[], [], [], new Set()];
    };
    /** The tokens of each call of `body`, in order. */
    async function sizesOf(body: object): Promise<number[]> {
      await begin();
      await send(body);
      const sizes = asks.map(({ tokens }) => tokens);
      reset();
      return sizes;
    }

    beforeAll(async () => {
      storage = host.storage();
      [logged, background, everyStep] = [[], [], []];
      capacityIsOn = false;
      app = build();
      const state = async () => (await (await app.fetch(new Request(`${ORIGIN}/api/state`))).json()) as EverythingAnswer;
      const items = ["bookshop", "library", "gallery", "museum", "atlas"].map((id) => ({ after: project(id) }));
      const { drafts } = (await admin("/api/drafts", await asSeenNow({ items }, state))) as EverythingAnswer;
      await admin("/api/publish", { drafts, note: "" });
      const set = (id: string, locale: string, chain: string[]) =>
        admin("/api/model-settings", { scope: { project: id, source: "all", locale }, settings: { chain }, revision: 0 });
      await set("library", "global", ["alpha", "beta"]);
      await set("gallery", "global", ["alpha", "beta", "gamma"]);
      await set("museum", "global", FIVE_MODELS);
      await set("museum", "pt-PT", FIVE_MODELS.slice(0, 4));
      await set("atlas", "pt-PT", ["beta"]);
      const grants = [{ project: "*", source: "*", locale: "*", permissions: ["translate"] }];
      const account = (await admin("/api/service-accounts", { name: "CI", grants, key: { name: "CI" } })) as { key: { secret: string } };
      secret = account.key.secret;
    });
    beforeEach(async () => {
      [logged, background, everyStep] = [[], [], []];
      reset();
      inFlight = new Map();
      capacityIsOn = true;
      provider = (call) => call.reply();
      acquire = (call) => world.capacity.acquireImmediate(call);
      release = (permit, last) => world.capacity.release(permit, last);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { subtle } = crypto;
      const digest = subtle.digest.bind(subtle);
      vi.spyOn(subtle, "digest").mockImplementation((...input) => whileBusy(digest(...input)));
      await storage.db.batch([{ sql: "DELETE FROM translation_replays" }]);
      app = build();
      status = unused;
      await app.fetch(new Request(`${ORIGIN}/ready`));
      logged = [];
      status = () => world.capacity.status();
      vi.useFakeTimers({ now: Date.now() + DAY, toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(async () => {
      try {
        everyStep = [];
        await pass(30 * SECOND, SECOND);
        await Promise.all(background);
        expect(
          granted.filter(({ id }) => !released.has(id)),
          "permits never given back",
        ).toEqual([]);
        expect((await world.capacity.status()).waiting.immediate).toBe(0);
        const lines = logged.map((record) => JSON.stringify(record)).join("\n");
        for (const words of ["Hello", "word word", SECRET_WORDS]) expect(lines).not.toContain(words);
      } finally {
        vi.useRealTimers();
        vi.restoreAllMocks();
      }
    });

    describe("at the edge of the first wait", () => {
      it.each([
        [10 * SECOND, 1.5 * SECOND],
        [200 * SECOND, 39.5 * SECOND],
      ])("a limit of %i ms waits exactly %i ms, also when asked in parts", async (timeMs, firstWait) => {
        for (const [freeAfter, status] of [
          [firstWait, 200],
          [firstWait + 1, 503],
        ] as const) {
          const permitMs = 60 * SECOND;
          await begin({ permitMs });
          await takeEverything();
          await pass(permitMs - freeAfter, SECOND);
          const running = start(HELLO, { on: build({ translationLimits: { timeMs } }) });
          await pass(firstWait - 1, firstWait - 1);
          expect(running.sent).toBeUndefined();
          await pass(1);
          const sent = await finish(running);
          expect([sent.status, sent.tookMs]).toEqual([status, firstWait]);
          expect(sent.record.translation?.waitedMs).toBe(firstWait);
        }
        expect(calls).toHaveLength(1);
      });

      it("is one wait when each locale has its own model", async () => {
        await begin();
        await takeEverything();
        const sent = await send({ ...ATLAS, content: paragraphs(3) });
        expect(sent).toMatchObject({ status: 503, retryAfter: "5", answer: { code: "CAPACITY_UNAVAILABLE" } });
        expect(sent.tookMs).toBe(ASKED);
        expect(asks.map(({ model, waitMs }) => [model, waitMs])).toEqual([
          ["alpha", ASKED - 500],
          ["beta", 500],
        ]);
        expect(calls).toEqual([]);
      });
    });

    describe("the time that a wait keeps for answers", () => {
      const THREE_LOCALES = { ...LIBRARY, content: `${paragraphs(2)}\n\n${"word ".repeat(700).trim()}`, targetLocales: LOCALES };
      const asked = (): [string, number][] => asks.map(({ model, waitMs }) => [model, waitMs]);
      const nobodyAnswers = (): void => {
        acquire = () => never();
      };
      /** All slots of these models are taken. The others have enough. */
      async function full(models: string[], limits: Partial<CapacityLimits> = {}): Promise<() => Promise<void>> {
        await begin({ slots: 40, pools: Object.fromEntries(models.map((model) => [model, { callsAtOnce: 4 }])), ...limits });
        const back: (() => Promise<void>)[] = [];
        for (const model of models) back.push(await takeEverything({ model }));
        return async () => {
          for (const giveBack of back) await giveBack();
        };
      }
      /** The real coordinator, with each answer `ms` on its way. */
      const farAway =
        (ms: number): typeof acquire =>
        async (call) => {
          const answer = await world.capacity.acquireImmediate(call);
          await wait(ms);
          return answer;
        };

      it.each<[what: string, body: object, waits: number[]]>([
        ["one model", HELLO, [9_500]],
        ["two", LIBRARY, [9_000, 500]],
        ["three", GALLERY, [8_500, 500, 500]],
        ["five", MUSEUM, [7_500, 500, 500, 500, 500]],
        ["one for each of two locales", ATLAS, [9_000, 500]],
        ["the same two for three locales and calls of two sizes", THREE_LOCALES, [9_000, 500]],
      ])("is half a second for %s, and each is asked once", async (_, body, waits) => {
        await full(FIVE_MODELS);
        expect(await send(body)).toMatchObject({ status: 503, tookMs: ASKED, answer: { code: "CAPACITY_UNAVAILABLE" } });
        expect(asked()).toEqual(waits.map((waitMs, index) => [FIVE_MODELS[index], waitMs]));
        expect(calls).toEqual([]);
      });

      it.each<[ms: number, what: string, body: object, models: number]>([
        [300, "two models", LIBRARY, 2],
        [499, "two models", LIBRARY, 2],
        [200, "three models", GALLERY, 3],
        [499, "three models", GALLERY, 3],
        [499, "five models", MUSEUM, 5],
        [300, "two models, one for each locale", ATLAS, 2],
        [300, "two models that three locales share", THREE_LOCALES, 2],
      ])("is enough at %i ms for each answer: the last of %s gets the call", async (ms, _, body, count) => {
        await full(FIVE_MODELS.slice(0, count - 1));
        acquire = farAway(ms);
        const sentAt = Date.now();
        expect((await finish(start(body), 100)).status).toBe(200);
        expect(asks.slice(0, count).map(({ model }) => model)).toEqual(FIVE_MODELS.slice(0, count));
        expect(new Set(calls.map(({ model }) => model))).toEqual(new Set([FIVE_MODELS[count - 1]]));
        expect((calls[0]?.at ?? Infinity) - sentAt).toBeLessThanOrEqual(FIRST_WAIT);
      });

      it("can be too short for slower answers: 503 after 10 seconds, and the slot that comes later goes back", async () => {
        await full(["alpha"]);
        const inUseByOthers = await inUse();
        acquire = farAway(600);
        expect(await finish(start(LIBRARY), 100)).toMatchObject({ status: 503, tookMs: FIRST_WAIT });
        expect([asked(), calls]).toEqual([
          [
            ["alpha", 9_000],
            ["beta", 0],
          ],
          [],
        ]);
        await pass(SECOND);
        expect([granted.length, released.size, await inUse()]).toEqual([1, 1, inUseByOthers]);
      });

      it.each([
        ["right at the end of its 9 seconds", 9_000, "alpha"],
        ["a millisecond later", 9_001, "beta"],
      ])("starts after them: a slot of the first of two models that is free %s", async (_, freeAfter, model) => {
        const permitMs = 30 * SECOND;
        await full(["alpha"], { permitMs });
        await pass(permitMs - freeAfter);
        const running = start(LIBRARY);
        await pass(8_999, 8_999);
        expect(calls).toEqual([]);
        await pass(1);
        expect(await finish(running)).toMatchObject({ status: 200, tookMs: 9_000 });
        expect(calls.map((call) => call.model)).toEqual([model]);
      });

      it("doesn't turn everybody away when every model opens in that time: the last one is still waited for", async () => {
        await begin();
        for (const model of ["alpha", "beta"]) await providerAsksToWait(model, 9_200);
        expect(await finish(start(ATLAS), 100)).toMatchObject({ status: 200, tookMs: 9_200, answer: { status: "success" } });
        expect(asked().slice(0, 2)).toEqual([
          ["alpha", 9_000],
          ["beta", ASKED],
        ]);
      });

      it("is no longer the first model's: 503 when only that one opens in it, unpaid, and the same key works after Retry-After", async () => {
        await full(["beta"]);
        await providerAsksToWait("alpha", 9_200);
        const sent = await finish(start(LIBRARY, { key: "opens-late" }), 100);
        expect(sent).toMatchObject({
          status: 503,
          tookMs: ASKED,
          retryAfter: "1",
          answer: { code: "CAPACITY_UNAVAILABLE", retryAfterSeconds: 1 },
        });
        expect(asked()).toEqual([
          ["alpha", 9_000],
          ["beta", ASKED],
        ]);
        expect([calls, granted]).toEqual([[], []]);

        await pass(Number(sent.retryAfter) * SECOND);
        expect(await finish(start(LIBRARY, { key: "opens-late" }), 100)).toMatchObject({ status: 200, tookMs: 0 });
        expect(calls.map(({ model }) => model)).toEqual(["alpha"]);
      });

      it.each<[what: string, body: object, waits: number[]]>([
        ["one model", HELLO, [1_500]],
        ["two", LIBRARY, [1_000, 500]],
        ["five", MUSEUM, [1_000, 0, 0, 0, 500]],
      ])("is at most half of a short wait, for %s", async (_, body, waits) => {
        await full(FIVE_MODELS);
        const on = build({ translationLimits: { timeMs: 10 * SECOND } });
        expect(await finish(start(body, { on }), 100)).toMatchObject({ status: 503, tookMs: 1_500 });
        expect(asked()).toEqual(waits.map((waitMs, index) => [FIVE_MODELS[index], waitMs]));
        nobodyAnswers();
        expect(await finish(start(body, { on }), 100)).toMatchObject({ status: 503, tookMs: 2_000 });
        // An ask that never ends would keep the work in the background for ever.
        background = [];
      });

      it.each<[what: string, usedMs: number, slow: (until: Promise<void>) => Partial<ConstellationOptions>, endsAt: number]>([
        [
          "the limits took 7 seconds to come",
          7 * SECOND,
          (until) => {
            status = () => until.then(() => world.capacity.status());
            return {};
          },
          FIRST_WAIT,
        ],
        [
          "the glossary took 41 seconds to read",
          41 * SECOND,
          (until) => ({ snapshots: { ...storage.snapshots, get: (key) => until.then(() => storage.snapshots.get(key)) } }),
          44 * SECOND,
        ],
      ])("is at most half of the 3 seconds that are left when %s", async (_, usedMs, slow, endsAt) => {
        await full(FIVE_MODELS);
        for (const [answers, tookMs] of [
          [true, endsAt - 500],
          [false, endsAt],
        ] as const) {
          asks = [];
          if (!answers) nobodyAnswers();
          const on = build(slow(wait(usedMs)));
          expect(await finish(start(MUSEUM, { on }), 100)).toMatchObject({ status: 503, tookMs });
          const waits = answers ? [1_500, 0, 0, 500, 500] : [1_500];
          expect(asked()).toEqual(waits.map((waitMs, index) => [FIVE_MODELS[index], waitMs]));
        }
        background = [];
      });

      it.each([
        [1_000, 1],
        [8_750, 2],
        [9_250, 3],
      ])("callers who leave after %i ms, at model %i of three: no further ask, and no slot stays taken", async (after, count) => {
        const giveBack = await full(FIVE_MODELS);
        const caller = new AbortController();
        const running = start(GALLERY, { signal: caller.signal });
        await pass(after, 250);
        expect(asks).toHaveLength(count);
        caller.abort();
        expect((await finish(running)).status).toBe(499);
        // Now the one they asked for last is free, and comes too late.
        await giveBack();
        await pass(20 * SECOND);
        expect([asks.length, granted.length, released.size, calls.length]).toEqual([count, 1, 1, 0]);
      });

      it("is there in later waits too: a free model in the middle isn't passed over", async () => {
        await begin();
        acquire = async (call) => {
          const answer = await (call.model === "beta" || asks.length === 1
            ? world.capacity.acquireImmediate(call)
            : busyAfterWaiting(call));
          await wait(300);
          return answer;
        };
        const sent = await finish(start({ ...GALLERY, content: paragraphs(2) }), 100);
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(calls.map(({ model }) => model)).toEqual(["alpha", "beta"]);
        // Of the 9.7 seconds that are left, a second is for alpha's and beta's answers. Gamma is the last one, which waits longer.
        expect(asked()).toEqual([
          ["alpha", 8_500],
          ["alpha", 8_700],
          ["beta", 200],
        ]);
      });

      it.each([
        [400, "four", "gamma"],
        [499, "four", "gamma"],
        [300, "five", "delta"],
        [499, "five", "delta"],
      ])("and is enough there at %i ms for each answer: the last but one of %s models gets the call", async (ms, count, free) => {
        await begin();
        acquire = async (call) => {
          if (asks.length === 1) return world.capacity.acquireImmediate(call);
          const answer = await (call.model === free ? world.capacity.acquireImmediate(call) : busyAfterWaiting(call));
          await wait(ms);
          return answer;
        };
        const targetLocales = [count === "four" ? "pt-PT" : "fr-FR"];
        const sent = await finish(start({ ...MUSEUM, content: paragraphs(2), targetLocales }), 50);
        expect(sent).toMatchObject({ status: 200, answer: { status: "success" } });
        expect(sent.tookMs).toBeLessThanOrEqual(FIRST_WAIT);
        expect(calls.map(({ model }) => model)).toEqual(["alpha", free]);
        expect(asks.slice(1).map(({ model }) => model)).toEqual(FIVE_MODELS.slice(0, FIVE_MODELS.indexOf(free) + 1));
      });

      it.each<[what: string, freeAfter: number, models: string[], waits: [string, number][]]>([
        ["has a slot in that half", 250, ["alpha", "alpha"], []],
        ["has none", Infinity, ["alpha", "beta"], [["beta", 0]]],
      ])("and is at most half of the last second there, when the first of three models %s", async (_, freeAfter, models, more) => {
        await begin();
        acquire = async (call) => {
          // The first slot takes 9 of the 10 seconds.
          if (asks.length === 1) await wait(9_000);
          else if (call.model === "alpha") {
            await wait(Math.min(freeAfter, call.waitMs));
            if (call.waitMs < freeAfter) return { granted: false, reason: "busy" };
          }
          return world.capacity.acquireImmediate(call);
        };
        const sent = await finish(start({ ...GALLERY, content: paragraphs(2) }), 50);
        expect(sent).toMatchObject({ status: 200, tookMs: 9_000 + Math.min(freeAfter, 500), answer: { status: "success" } });
        expect(asked()).toEqual([["alpha", 8_500], ["alpha", 500], ...more]);
        expect(calls.map(({ model }) => model)).toEqual(models);
      });

      const closedForAMinute = { granted: false, reason: "rate", retryAfterMs: MINUTE } as const;

      it("and the second of four models gets that half when the first is closed, which took no time", async () => {
        await begin();
        acquire = async (call) => {
          if (asks.length === 1) await wait(9_000);
          else if (call.model === "alpha") return closedForAMinute;
          else await wait(250);
          return world.capacity.acquireImmediate(call);
        };
        const sent = await finish(start({ ...MUSEUM, content: paragraphs(2), targetLocales: ["pt-PT"] }), 50);
        expect(sent).toMatchObject({ status: 200, tookMs: 9_250, answer: { status: "success" } });
        expect(asked()).toEqual([
          ["alpha", 8_000],
          ["alpha", 500],
          ["beta", 500],
        ]);
      });

      it("and also when that one was waited for in vain before, which the next wait has nothing to do with", async () => {
        await begin();
        acquire = async (call) => {
          // Alpha keeps the first call waiting for 8 seconds, and is closed for the second. Beta gives the first slot after 9.
          if (call.model === "alpha") return asks.length === 1 ? busyAfterWaiting(call) : closedForAMinute;
          if (asks.length === 2) await wait(SECOND);
          else await wait(250);
          return world.capacity.acquireImmediate(call);
        };
        const sent = await finish(start({ ...MUSEUM, content: paragraphs(2), targetLocales: ["pt-PT"] }), 50);
        expect(sent).toMatchObject({ status: 200, tookMs: 9_250, answer: { status: "success" } });
        expect(asked()).toEqual([
          ["alpha", 8_000],
          ["beta", 500],
          ["alpha", 500],
          ["beta", 500],
        ]);
        expect(calls.map(({ model }) => model)).toEqual(["beta", "beta"]);
      });
    });

    describe("a chain of three models", () => {
      it("that say no for three reasons: waits only for the one that may still free up", async () => {
        const [size = 0] = await sizesOf(GALLERY);
        await begin({ pools: { beta: { callsAtOnce: 4 }, gamma: { tokensPerMinute: size - 1 } } });
        await providerAsksToWait("alpha", 100 * SECOND);
        await takeEverything({ model: "beta" });
        const sent = await send(GALLERY);
        // Until gamma is asked, nobody knows that it can never take the call.
        expect(sent).toMatchObject({ status: 503, retryAfter: "5", answer: { code: "CAPACITY_UNAVAILABLE" }, tookMs: ASKED - 500 });
        expect(calls).toEqual([]);
      });

      it("that are all certain to say no: answers at once with the first time anything opens", async () => {
        const [size = 0] = await sizesOf(GALLERY);
        await begin({ pools: { gamma: { tokensPerMinute: size - 1 } } });
        await providerAsksToWait("alpha", 100 * SECOND + 1);
        await providerAsksToWait("beta", 70 * SECOND + 1);
        const sent = await send(GALLERY);
        expect(sent).toMatchObject({ status: 503, tookMs: 0, retryAfter: "71", answer: { code: "CAPACITY_UNAVAILABLE" } });
        expect(calls).toEqual([]);
      });

      it("whose later calls get no slot says so, and not that time ran out", async () => {
        await begin();
        acquire = onlyFirst(1);
        const sent = await send({ ...GALLERY, targetLocales: ["fr-FR", "pt-PT"] });
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial" } });
        expect(codes(sent, "pt-PT")).toEqual(["CAPACITY_UNAVAILABLE"]);
      });

      it("whose first two models fail and whose third gets no slot says when, but not that a retry is free", async () => {
        await begin();
        provider = () => {
          throw providerError({ kind: "down", status: 502 });
        };
        acquire = (call) => (call.model === "gamma" ? busyAfterWaiting(call) : world.capacity.acquireImmediate(call));
        const sent = await send(GALLERY);
        expect(sent).toMatchObject({ status: 500, retryAfter: null, answer: { code: "TRANSLATION_FAILED", usage: { calls: 4 } } });
        expect(codes(sent)).toEqual(["PROVIDER_ERROR", "CAPACITY_UNAVAILABLE"]);
        expect(sent.answer.retryAfterSeconds).toBe(5);
      });
    });

    describe("a call that only the last model finds too large", () => {
      it("doesn't say the text is too long when the first model took it", async () => {
        const [size = 0] = await sizesOf(LIBRARY);
        await begin({ pools: { beta: { tokensPerMinute: size - 1 } } });
        provider = () => {
          throw providerError({ kind: "down", status: 502 });
        };
        const sent = await send(LIBRARY);
        // alpha takes the text: it was sent there twice.
        expect(calls.map(({ model }) => model)).toEqual(["alpha", "alpha"]);
        expect(codes(sent)).toEqual(["PROVIDER_ERROR"]);
      });

      it("says to try again when the first model, busy for it, has given a slot to another text meanwhile", async () => {
        const [size = 0] = await sizesOf(LIBRARY);
        await begin({ pools: { beta: { tokensPerMinute: size - 1 } } });
        acquire = async (call) => {
          const nth = asks.length;
          if (call.model === "beta") {
            await wait(400);
            return world.capacity.acquireImmediate({ ...call, waitMs: 0 });
          }
          // pt-PT gets no slot of alpha. de-DE gets one just after that, while beta's answer for pt-PT is on its way.
          if (nth === 2) return busyAfterWaiting(call);
          if (nth === 3) {
            await wait(call.waitMs + 100);
            return world.capacity.acquireImmediate({ ...call, waitMs: 0 });
          }
          return world.capacity.acquireImmediate(call);
        };
        const sent = await send({ ...LIBRARY, targetLocales: LOCALES });
        expect(sent.status).toBe(200);
        expect(codes(sent, "de-DE")).toEqual([]);
        expect(codes(sent, "pt-PT")).toEqual(["CAPACITY_UNAVAILABLE"]);
      });
    });

    describe("repeats with an Idempotency-Key", () => {
      it("are told the first still runs while it waits, and may use the key again after a refusal", async () => {
        await begin();
        const giveBack = await takeEverything();
        const first = start(HELLO, { key: "k1" });
        await pass(2 * SECOND);
        const repeat = await send(HELLO, { key: "k1" });
        expect(repeat).toMatchObject({ status: 409, answer: { code: "REQUEST_IN_PROGRESS" } });
        expect(asks).toHaveLength(1);
        expect((await finish(first)).status).toBe(503);
        await giveBack();
        const other = await send({ ...HELLO, content: "Another" }, { key: "k1" });
        expect(other).toMatchObject({ status: 200, answer: { status: "success" } });
      });
    });

    describe("a coordinator that misbehaves", () => {
      it("throws at once instead of rejecting: 503 at once, and no call", async () => {
        await begin();
        let tries = 0;
        const thrower: Capacity = {
          ...capacity,
          acquireImmediate: () => {
            tries += 1;
            throw new TypeError("no stub");
          },
        };
        const sent = await send(HELLO, { on: build({ capacity: thrower }) });
        expect(sent).toMatchObject({ status: 503, retryAfter: "5", tookMs: 0, answer: { code: "CAPACITY_UNAVAILABLE" } });
        expect([tries, calls.length]).toEqual([2, 0]);
      });

      it("throws at once on release: the answer comes and the slot goes back later", async () => {
        await begin();
        let tries = 0;
        const thrower: Capacity = {
          ...capacity,
          release: (permit, last) => {
            tries += 1;
            if (tries < 3) throw new TypeError("no stub");
            return capacity.release(permit, last);
          },
        };
        const sent = await send(HELLO, { on: build({ capacity: thrower }) });
        expect(sent).toMatchObject({ status: 200, tookMs: 0 });
        await pass(3 * SECOND);
        expect([tries, await inUse()]).toEqual([3, 0]);
      });

      it("fails late and then never answers: 503 after 10 s", async () => {
        await begin();
        acquire = async () => {
          if (asks.length > 1) return never();
          await wait(9 * SECOND);
          throw new Error("overloaded");
        };
        const running = start(HELLO);
        await pass(FIRST_WAIT - 1, FIRST_WAIT - 1);
        expect(running.sent).toBeUndefined();
        await pass(1);
        expect(await finish(running)).toMatchObject({ status: 503, tookMs: FIRST_WAIT, retryAfter: "5" });
        expect(calls).toEqual([]);
        // A hanging ask would keep the work in the background for ever.
        background = [];
      });

      it("fails in the second part of a long first wait, once: waits on", async () => {
        await begin();
        const giveBack = await takeEverything();
        acquire = (call) => (asks.length === 2 ? Promise.reject(new Error("overloaded")) : world.capacity.acquireImmediate(call));
        const running = start(HELLO, { on: build({ translationLimits: { timeMs: 200 * SECOND } }) });
        await pass(30 * SECOND);
        await giveBack();
        expect(await finish(running)).toMatchObject({ status: 200, tookMs: 30 * SECOND });
      });
    });

    describe("texts of another locale that stood behind those that waited for a slot", () => {
      const busyAfter =
        (lateMs: number) =>
        async ({ waitMs }: ImmediateCall): Promise<CapacityAnswer> => {
          await wait(waitMs + lateMs);
          return { granted: false, reason: "busy" };
        };

      it.each<[what: string, later: (call: ImmediateCall) => Promise<CapacityAnswer>, expected: string[]]>([
        ["answers in time", busyAfter(0), []],
        ["answers too late", busyAfter(600), ["CAPACITY_UNAVAILABLE"]],
        ["never answers", () => never(), ["CAPACITY_UNAVAILABLE"]],
      ])("never say that time ran out when the coordinator %s", async (_, later, expected) => {
        await begin();
        const asksFor = (model: string): number => asks.filter((ask) => ask.model === model).length;
        acquire = (call) => (call.model === "alpha" && asksFor("alpha") > 1 ? later(call) : world.capacity.acquireImmediate(call));
        const sent = await send({ ...ATLAS, content: paragraphs(5) });
        // An ask that never ends would keep the work in the background for ever.
        background = [];
        expect(sent).toMatchObject({ status: 200, answer: { status: "partial" } });
        expect([codes(sent, "fr-FR"), codes(sent, "pt-PT")]).toEqual([["CAPACITY_UNAVAILABLE"], expected]);
        expect(asksFor("beta")).toBe(expected.length === 0 ? 5 : 0);
      });
    });

    describe("callers who leave", () => {
      it("between two parts of a wait for a limit per minute: 499, and no further ask", async () => {
        await begin({ pools: { alpha: { requestsPerMinute: 8 } } });
        for (const _ of range(7)) {
          const answer = await world.capacity.acquireImmediate({ model: "alpha", project: "other", tokens: 1, waitMs: 0 });
          if (answer.granted) await world.capacity.release(answer.permit);
        }
        // The limit opens 35 s after the request, so the second call waits in the app before it asks again.
        await pass(25 * SECOND);
        const caller = new AbortController();
        const running = start({ ...HELLO, targetLocales: ["fr-FR", "pt-PT"] }, { signal: caller.signal });
        await pass(2 * SECOND);
        expect(running.sent).toBeUndefined();
        const asked = asks.length;
        caller.abort();
        expect((await finish(running)).status).toBe(499);
        await pass(40 * SECOND, SECOND);
        expect(asks).toHaveLength(asked);
        expect(calls).toHaveLength(1);
        expect(await inUse()).toBe(0);
      });

      it.each([0, 100, 250, 300, 750, 1_000])("%i ms into the retries of a failing model: every slot comes back", async (after) => {
        await begin();
        provider = () => {
          throw providerError({ kind: "down", status: 502 });
        };
        const caller = new AbortController();
        const running = start({ ...GALLERY, targetLocales: LOCALES }, { signal: caller.signal });
        await settle();
        if (after > 0) await pass(after, 50);
        caller.abort();
        await finish(running);
        await settle();
        expect(await inUse()).toBe(0);
        expect(calls.length).toBeGreaterThan(0);
      });
    });

    describe("odd things from the provider", () => {
      it.each([
        ["huge", { inputTokens: 1e308, outputTokens: 1e308 }],
        ["negative", { inputTokens: -1e9, outputTokens: 0 }],
        ["fractions", { inputTokens: 1.5, outputTokens: 0.25 }],
        ["missing", {}],
      ])("%s token counts leave no slot taken and no broken coordinator", async (_, used) => {
        await begin({ pools: { alpha: { tokensPerMinute: 100_000 } } });
        provider = (call) => call.reply(used as ProviderResponseInfo);
        expect((await send(HELLO)).status).toBe(200);
        await pass(SECOND);
        expect(await inUse()).toBe(0);
        const next = await send(HELLO);
        if (next.status !== 200) {
          expect(next).toMatchObject({ status: 503, answer: { code: "CAPACITY_UNAVAILABLE" } });
          expect(next.retryAfter).toBe("59");
          await pass(MINUTE, SECOND);
          provider = (call) => call.reply();
          expect((await send(HELLO)).status).toBe(200);
        }
      });

      it.each([Number.NaN, -1, 0.5, Number.POSITIVE_INFINITY, 1e300])(
        "a wish to wait of %d ms gives a whole Retry-After and no stuck slot",
        async (retryAfterMs) => {
          await begin();
          provider = () => {
            throw providerError({ kind: "busy", status: 429, retryAfterMs });
          };
          const sent = await send(HELLO);
          expect(sent.answer.usage?.calls).toBeGreaterThan(0);
          await pass(SECOND);
          provider = (call) => call.reply();
          const next = await send(HELLO);
          if (next.status === 503) {
            // A day at most, less the few seconds since.
            expect(Number(next.retryAfter)).toBeGreaterThan(86_390);
            expect(Number(next.retryAfter)).toBeLessThanOrEqual(86_400);
          } else expect(next.status).toBe(200);
          await pass(SECOND);
          expect(await inUse()).toBe(0);
        },
      );
    });

    describe("without trouble, shared capacity changes nothing", () => {
      it.each(range(seeds))("seed %i: the same calls and the same answer as without it", async (seed) => {
        const random = randomFrom(seed + 7);
        const pick = <T>(list: T[]): T => list[random(list.length)] as T;
        const targetLocales = LOCALES.slice(0, 1 + random(3));
        const texts = range(1 + random(4)).map((index) => `${index + 1} ${"word ".repeat(pick([3, 900])).trim()}`);
        const bodies = [
          { content: texts.join("\n\n") },
          { content: `# Title\n\n${texts.join("\n\n")}`, format: "markdown" },
          {
            content: Object.fromEntries(texts.map((text, index) => [`key${index}`, text])),
            format: "catalog",
            messageSyntax: "icu",
          },
        ];
        const body = { ...pick(bodies), project: pick(["bookshop", "library", "gallery"]), targetLocales };
        const run = async (withCapacity: boolean) => {
          await begin({ slots: 100 });
          reset();
          const seen = new Map<string, number>();
          provider = async (call) => {
            const id = `${call.model} ${call.system} ${call.prompt}`;
            const nth = (seen.get(id) ?? 0) + 1;
            seen.set(id, nth);
            // Every call of a round is out before the first reply of it.
            await wait(SECOND);
            let hash = seed;
            for (const char of `${call.model}${call.target}${call.text.slice(0, 3)}${nth}`)
              hash = (hash * 31 + char.charCodeAt(0)) % 100_003;
            const fate = hash % 8;
            if (fate === 0) throw providerError({ kind: "down", status: 502 });
            if (fate === 1) throw new PermanentProviderError(SECRET_WORDS);
            if (fate === 2 && call.model !== "gamma")
              throw new PermanentProviderError(SECRET_WORDS, { cause: new ModelUnavailableError(call.model) });
            if (fate === 3) return "no markers at all";
            return call.reply();
          };
          capacityIsOn = withCapacity;
          const sent = await send(body, { on: build() });
          capacityIsOn = true;
          const { requestId: _, ...answer } = sent.answer;
          return { status: sent.status, answer, calls: calls.map(({ model, target, text }) => `${model} ${target} ${text}`).toSorted() };
        };
        const alone = await run(false);
        const shared = await run(true);
        expect(alone.calls.length).toBeGreaterThan(0);
        expect(shared).toEqual(alone);
        await pass(SECOND);
        expect(await inUse()).toBe(0);
      });
    });

    describe("random traffic with everything going wrong", () => {
      it.each(range(seeds))("seed %i: no limit is passed, everybody hears back, and no slot stays taken", async (seed) => {
        const random = randomFrom(seed + 1_000);
        const pick = <T>(list: T[]): T => list[random(list.length)] as T;
        const slots = 3 + random(8);
        const pools = {
          alpha: random(2) === 0 ? { callsAtOnce: 4 + random(3) } : { requestsPerMinute: 8 + random(24) },
          beta: random(2) === 0 ? { tokensPerMinute: 6_000 + random(30_000) } : { callsAtOnce: 4 },
          ...(random(2) === 0 ? { gamma: { requestsPerMinute: 8 + random(10) } } : {}),
        };
        const isShared = random(3) === 0;
        const limits: CapacityLimits["pools"] = isShared ? { shared: { models: ["alpha", "beta"], ...pools.alpha } } : pools;
        await begin({ slots, userSlots: 1, pools: limits });
        const starts: { model: string; at: number }[] = [];
        const seenCalls = new Set<Call>();
        provider = async (call) => {
          const fate = random(20);
          if (fate === 0) return never();
          await wait(random(6_000));
          if (fate === 1 || fate === 2) throw providerError({ kind: "down", status: 502 });
          if (fate === 3) throw providerError({ kind: "busy", status: 429, retryAfterMs: random(30_000) });
          if (fate === 4) throw new PermanentProviderError(SECRET_WORDS);
          if (fate === 5) return "no markers";
          return call.reply({ inputTokens: random(3_000), outputTokens: random(1_000) });
        };
        acquire = async (call) => {
          const fate = random(30);
          if (fate === 0) throw new Error("overloaded");
          if (fate === 1) await wait(random(2_000));
          if (fate === 2) await wait(15 * SECOND);
          return world.capacity.acquireImmediate(call);
        };
        status = async () => {
          const fate = random(30);
          if (fate === 0) throw new Error("overloaded");
          if (fate === 1) await wait(15 * SECOND);
          return world.capacity.status();
        };
        const failures = new Map<string, number>();
        release = async (permit, last) => {
          const failed = failures.get(permit.id) ?? 0;
          if (failed < 2 && random(8) === 0) {
            failures.set(permit.id, failed + 1);
            throw new Error("overloaded");
          }
          if (random(10) === 0) await wait(random(3_000));
          return world.capacity.release(permit, last);
        };
        const jobs = range(random(2) === 0 ? 0 : 6).map((job) => ({
          call: { model: pick(["alpha", "beta"]), project: `p${job}`, tokens: 200, jobId: `job-${job}`, locale: "pt-PT" },
          permit: undefined as Permit | undefined,
          endsAt: 0,
        }));
        const requests = range(7).map((index) => ({
          tag: `Q${index}x`,
          startsAt: random(40) * 500,
          leavesAfter: random(4) === 0 ? random(80) * 250 : Infinity,
          project: pick(["bookshop", "library", "gallery", "atlas"]),
          targetLocales: LOCALES.slice(0, 1 + random(3)),
          count: 1 + random(3),
          caller: new AbortController(),
          running: undefined as Running | undefined,
        }));
        const begunAt = Date.now();
        const check = async (): Promise<void> => {
          for (const call of calls)
            if (!seenCalls.has(call)) {
              seenCalls.add(call);
              starts.push(call);
            }
          const open = [...inFlight.keys()];
          const live = granted.filter(({ id, expiresAt }) => !released.has(id) && expiresAt > Date.now());
          const { inUse } = await world.capacity.status();
          expect(inUse.immediate + inUse.background, "slots").toBeLessThanOrEqual(slots);
          for (const models of isShared ? [["alpha", "beta"], ["gamma"]] : [["alpha"], ["beta"], ["gamma"]]) {
            const model = models.join(" and ");
            const isTheirs = (call: { model: string }): boolean => models.includes(call.model);
            const running = open.filter(isTheirs).length;
            const { callsAtOnce, requestsPerMinute, tokensPerMinute } = limits[models.length > 1 ? "shared" : model] ?? {};
            expect(running, `${model}: calls beyond the permits out`).toBeLessThanOrEqual(live.filter(isTheirs).length);
            if (callsAtOnce) expect(running, `${model}: calls at once`).toBeLessThanOrEqual(callsAtOnce);
            const lastMinute = (at: number): boolean => at > Date.now() - 59 * SECOND;
            if (requestsPerMinute)
              expect(starts.filter((call) => isTheirs(call) && lastMinute(call.at)).length, `${model}: requests`).toBeLessThanOrEqual(
                requestsPerMinute,
              );
            if (tokensPerMinute)
              expect(
                granted.filter((permit) => isTheirs(permit) && lastMinute(permit.at)).reduce((total, { tokens }) => total + tokens, 0),
                `${model}: tokens`,
              ).toBeLessThanOrEqual(tokensPerMinute);
          }
          expect(open.length, "calls of all users").toBeLessThanOrEqual(slots);
        };
        everyStep.push(async () => {
          for (const worker of jobs) {
            if (worker.permit && worker.endsAt > Date.now()) continue;
            if (worker.permit) await world.capacity.release(worker.permit);
            const answer = await world.capacity.acquireBackground(worker.call);
            worker.permit = answer.granted ? answer.permit : undefined;
            worker.endsAt = Date.now() + 3 * SECOND;
          }
          for (const request of requests) {
            if (!request.running && Date.now() >= begunAt + request.startsAt) {
              const body = {
                project: request.project,
                targetLocales: request.targetLocales,
                content: paragraphs(request.count, request.tag),
              };
              request.running = start(body, { signal: request.caller.signal });
            }
            if (request.running && !request.running.sent && Date.now() >= request.running.sentAt + request.leavesAfter)
              request.caller.abort();
          }
          await check();
        });
        while (requests.some(({ running }) => !running?.sent)) {
          await pass(500);
          expect(Date.now() - begunAt, "everybody hears back").toBeLessThan(3 * MINUTE);
        }

        expect(calls.length).toBeGreaterThan(0);
        for (const { tag, running } of requests) {
          const sent = running?.sent as Sent;
          const mine = calls.filter(({ text }) => text.startsWith(tag));
          const context = `${tag} ${sent.status} ${sent.answer.code ?? sent.answer.status}`;
          expect([200, 413, 499, 500, 503, 504], context).toContain(sent.status);
          expect(sent.tookMs, context).toBeLessThanOrEqual(STOP_AT + 500);
          expect(sent.record.translation?.waitedMs ?? 0, context).toBeLessThanOrEqual(FIRST_WAIT);
          if (mine[0]) expect(mine[0].at - (running as Running).sentAt, `${context}: first call`).toBeLessThanOrEqual(FIRST_WAIT);
          for (const call of mine) expect(call.at, `${context}: a call after the answer`).toBeLessThanOrEqual(sent.answeredAt);
          const problems = Object.values(sent.answer.results ?? {}).flatMap(({ errors }) => errors.map(({ code }) => code));
          const isWithoutSlot = problems.includes("CAPACITY_UNAVAILABLE");
          const onlyWithoutSlot = isWithoutSlot && problems.every((code) => code === "CAPACITY_UNAVAILABLE");
          if (sent.status === 503) {
            expect(sent.answer.code, context).toBe("CAPACITY_UNAVAILABLE");
            expect(sent.retryAfter, context).toMatch(/^[1-9]\d*$/);
            expect(sent.retryAfter, context).toBe(String(sent.answer.retryAfterSeconds));
            expect(mine, `${context}: nothing was paid`).toHaveLength(0);
            if (sent.answer.results) expect(onlyWithoutSlot, context).toBe(true);
          } else {
            expect(sent.retryAfter, context).toBeNull();
            expect(sent.answer.retryAfterSeconds !== undefined, context).toBe(isWithoutSlot);
            if (sent.answer.status === "failed") expect(onlyWithoutSlot && mine.length === 0, context).toBe(false);
          }
          if (sent.answer.usage) expect(sent.answer.usage.calls, context).toBe(mine.length);
          for (const [locale, { errors }] of Object.entries(sent.answer.results ?? {}))
            for (const { segment } of errors) {
              const found = errors.filter((error) => error.segment === segment).map(({ code }) => code);
              const carried = mine.filter(({ target, text }) => target === locale && text.startsWith(`${tag}${segment ?? ""} `));
              if (found.join() === "CAPACITY_UNAVAILABLE") expect(carried, `${context}: ${locale} ${segment} was sent`).toHaveLength(0);
            }
        }
        everyStep = [];
        // Somebody who left can have an ask out for up to 25 s.
        await pass(30 * SECOND, SECOND);
        await Promise.all(background);
        const atTheEnd = await world.capacity.status();
        expect([atTheEnd.inUse.immediate, atTheEnd.blocked.immediate, atTheEnd.waiting.immediate]).toEqual([0, 0, 0]);
      });
    });
  });
}
