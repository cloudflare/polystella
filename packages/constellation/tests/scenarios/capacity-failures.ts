// Attacks on the shared capacity, written from its requirements. Web APIs only: tests/capacity-failures.test.ts runs them on the
// source with SQLite, and tests/workerd/capacity-failures.test.ts on the built package with its Durable Object.
import { describe, expect, it } from "vitest";

import {
  type Call,
  type CallKind,
  type CallReport,
  type CapacityAnswer,
  type CapacityLimits,
  type Permit,
  type PoolLimits,
  checkLimits,
} from "../../src/capacity/capacity.js";
import { randomFrom } from "../fixtures.js";
import type { CapacityWorld, StartCapacity } from "./capacity.js";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const PERMIT_MS = 165 * SECOND;
const MODEL = "workers-ai/model-a/main-key";
const OTHER_MODEL = "workers-ai/model-b/main-key";
const THIRD_MODEL = "workers-ai/model-c/main-key";
const UNAVAILABLE = { name: "CapacityUnavailableError", retriable: true };

export function defineCapacityFailureScenario(start: StartCapacity, where: string, seeds: number): void {
  describe(`shared capacity under attack ${where}`, () => {
    let world: CapacityWorld;

    const begin = async (limits: Partial<CapacityLimits> = {}): Promise<void> => {
      world = await start(limits);
    };
    const user = (call: Partial<Call> & { waitMs?: number } = {}) =>
      world.capacity.acquireImmediate({ model: MODEL, project: "bookshop", tokens: 1, waitMs: 0, ...call });
    const background = (who: string, call: Partial<Call> = {}) => {
      const [jobId = "", locale = "pt-PT"] = who.split(" ");
      return world.capacity.acquireBackground({ model: MODEL, project: `project of ${jobId}`, tokens: 1, jobId, locale, ...call });
    };
    const granted = async (answer: Promise<CapacityAnswer>): Promise<Permit> => {
      const result = await answer;
      expect(result).toMatchObject({ granted: true });
      return (result as { permit: Permit }).permit;
    };
    const permits = (count: number, ask: (index: number) => Promise<CapacityAnswer>) =>
      Promise.all(Array.from({ length: count }, (_, index) => granted(ask(index))));
    const status = () => world.capacity.status();
    const inUse = async () => (await status()).inUse;
    const release = (permit: Permit, last?: CallReport) => world.capacity.release(permit, last);
    const yes = (answers: CapacityAnswer[]) => answers.flatMap((answer) => (answer.granted ? [answer.permit] : []));
    /** An answer that may not have come yet. Rejections are kept, so a restart can't leave one unhandled. */
    const watched = (promise: Promise<CapacityAnswer>) => {
      const seen: { answer?: CapacityAnswer; error?: unknown } = {};
      promise.then(
        (answer) => (seen.answer = answer),
        (error: unknown) => (seen.error = error),
      );
      return seen;
    };

    describe("the users' share of both limits", () => {
      it("holds when a hundred callers of both kinds ask at the same moment on two pools", async () => {
        const pools = { [MODEL]: { requestsPerMinute: 8 }, [OTHER_MODEL]: { tokensPerMinute: 800 } };
        await begin({ pools });
        const answers = await Promise.all(
          Array.from({ length: 50 }, (_, index) => [
            background(`job${index}`, { model: index % 2 ? MODEL : OTHER_MODEL, tokens: 100 }),
            background(`late${index}`, { model: index % 2 ? OTHER_MODEL : MODEL, tokens: 100 }),
          ]).flat(),
        );
        const turns = yes(answers);
        expect(turns.length).toBeLessThanOrEqual(6);
        expect(new Set(turns.map(({ id }) => id)).size).toBe(turns.length);
        await permits(2, (index) => user({ model: index ? MODEL : OTHER_MODEL, tokens: 100 }));
        expect((await inUse()).immediate).toBe(2);
      });

      it("doesn't let a running turn's later, larger call eat it", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        const turn = await granted(background("job", { tokens: 100 }));
        expect(await world.capacity.renew(turn, 700)).toMatchObject({ granted: false });
        await granted(user({ tokens: 250 }));
      });

      it("counts what a turn's last call really used, also after a restart", async () => {
        const limits = { pools: { [MODEL]: { tokensPerMinute: 1_000 } } };
        await begin(limits);
        const turn = await granted(background("job", { tokens: 100 }));
        await granted(world.capacity.renew(turn, 100, { tokens: 600 }));
        await world.restart(limits);
        expect(await world.capacity.renew(turn, 100)).toMatchObject({ granted: false, reason: "rate" });
        expect(await user({ tokens: 301 })).toMatchObject({ granted: false, reason: "rate" });
        await granted(user({ tokens: 300 }));
      });

      it("counts a release that is repeated only once", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        const permit = await granted(user({ tokens: 100 }));
        expect(await release(permit, { tokens: 400 })).toBe(true);
        expect(await release(permit, { tokens: 400 })).toBe(false);
        await granted(user({ tokens: 600 }));
      });

      it.each([Number.NaN, -1_000_000, Infinity])("isn't lost by a report that says a call used %s tokens", async (tokens) => {
        const limits = { pools: { [MODEL]: { tokensPerMinute: 1_000 } } };
        await begin(limits);
        await release(await granted(user({ tokens: 600 })), { tokens }).catch(() => undefined);
        await world.restart(limits);
        expect(await user({ tokens: 401 })).toMatchObject({ granted: false });
        await world.advance(2 * MINUTE);
        await granted(user({ tokens: 1_000 }));
        expect(await user({ tokens: 1 })).toMatchObject({ granted: false, reason: "rate" });
      });

      it("lets a user's large call through in the end, beside endless small background calls", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        const small = async (): Promise<void> => {
          const answer = await background("job", { tokens: 100 });
          if (answer.granted) await release(answer.permit);
        };
        for (let call = 0; call < 8; call += 1) await small();
        const large = watched(user({ tokens: 800, waitMs: 5 * MINUTE }));
        for (let time = 0; time < 5 * MINUTE && !large.answer; time += 5 * SECOND) {
          await small();
          await world.advance(5 * SECOND);
          await status();
        }
        expect(large.answer).toMatchObject({ granted: true });
      });

      it("serves every user within it at once, at any moment of random background demand on two pools", { timeout: 120_000 }, async () => {
        const limits = {
          pools: { [MODEL]: { requestsPerMinute: 16, tokensPerMinute: 4_000 }, [OTHER_MODEL]: { requestsPerMinute: 8 } },
        };
        const share: Record<string, { requests: number; tokens: number }> = {
          [MODEL]: { requests: 4, tokens: 1_000 },
          [OTHER_MODEL]: { requests: 2, tokens: Infinity },
        };
        let users = 0;
        let turns = 0;
        for (let seed = 1; seed <= Math.ceil(seeds / 5); seed += 1) {
          const random = randomFrom(seed);
          await begin(limits);
          let held: Permit[] = [];
          const asked: { model: string; at: number; tokens: number }[] = [];
          for (let event = 0; event < 150; event += 1) {
            const model = random(2) ? MODEL : OTHER_MODEL;
            const dice = random(100);
            if (dice < 40) {
              const answer = await background(`j${random(5)} l${random(3)}`, { model, tokens: 1 + random(900), project: `p${random(3)}` });
              if (answer.granted) {
                held.push(answer.permit);
                turns += 1;
              }
            } else if (dice < 55 && held.length > 0) {
              const permit = held[random(held.length)] as Permit;
              const answer = await world.capacity.renew(permit, 1 + random(900));
              if (answer.granted) turns += 1;
            } else if (dice < 68 && held.length > 0) {
              const permit = held[random(held.length)] as Permit;
              held = held.filter((other) => other !== permit);
              await release(permit);
            } else if (dice < 85) {
              const tokens = 1 + random(400);
              const recent = asked.filter((call) => call.model === model && call.at > Date.now() - MINUTE - 5 * SECOND);
              const most = share[model] as { requests: number; tokens: number };
              const isWithin = recent.length < most.requests && recent.reduce((sum, call) => sum + call.tokens, 0) + tokens <= most.tokens;
              if (!isWithin) continue;
              const answer = await user({ model, tokens });
              expect(answer, `seed ${seed}, event ${event}: a user within the share`).toMatchObject({ granted: true });
              asked.push({ model, at: Date.now(), tokens });
              users += 1;
              await release((answer as { permit: Permit }).permit);
            } else if (dice < 88) {
              await world.restart(limits);
            } else {
              await world.advance(random(8 * SECOND));
            }
          }
        }
        expect(users).toBeGreaterThan(seeds);
        expect(turns).toBeGreaterThan(seeds);
      });
    });

    describe("background work under steady users", () => {
      it("is woken and served while users queue for every request a minute", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 8 } } });
        const queue: ReturnType<typeof watched>[] = [];
        await background("job", { tokens: 1 });
        let calls = 0;
        let seenWakes = 0;
        for (let time = 0; time < 10 * MINUTE; time += 5 * SECOND) {
          while (queue.filter(({ answer }) => !answer).length < 20) {
            queue.push(watched(user({ waitMs: 5 * MINUTE })));
            await status();
          }
          for (const waiter of queue.splice(0)) {
            if (waiter.answer?.granted) await release(waiter.answer.permit);
            else if (!waiter.answer) queue.push(waiter);
          }
          // Its worker asks only when woken, and after a long while without a wake-up.
          if (world.woken.length > seenWakes || time % (2 * MINUTE) === 0) {
            seenWakes = world.woken.length;
            const answer = await background("job");
            if (answer.granted) {
              calls += 1;
              await release(answer.permit);
              await background("job");
            }
          }
          await world.advance(5 * SECOND);
          await status();
        }
        expect(calls).toBeGreaterThanOrEqual(5);
      });

      it("gets a call through that is far larger than its share", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        let calls = 0;
        for (let time = 0; time < 10 * MINUTE; time += 5 * SECOND) {
          const answer = await background("job", { tokens: 700 });
          if (answer.granted) {
            calls += 1;
            await release(answer.permit);
          }
          for (let index = 0; index < 3; index += 1) {
            const own = await user({ tokens: 100 });
            if (own.granted) await release(own.permit);
          }
          await world.advance(5 * SECOND);
        }
        expect(calls).toBeGreaterThanOrEqual(3);
      });
    });

    describe("turns while others come and go", () => {
      /** How many of `rounds` turns of the one background slot go to `veteran`, while a newcomer arrives before each. */
      const turnsOf = async (veteran: string, call: Partial<Call>, newcomer: (round: number) => string, rounds: number) => {
        await begin({ slots: 3 });
        let running = await granted(background("first"));
        await background(veteran, call);
        const order: string[] = [];
        for (let round = 0; round < rounds; round += 1) {
          await background(newcomer(round), call);
          await release(running);
          const who = world.woken.at(-1) ?? "";
          order.push(who);
          running = await granted(background(who, call));
          if (who === veteran) await background(veteran, call);
          await world.advance(SECOND);
        }
        return order.filter((who) => who === veteran).length;
      };

      it("don't let new locales of a job starve an old one", async () => {
        expect(await turnsOf("job old", { project: "museum" }, (round) => `job new${round}`, 20)).toBeGreaterThanOrEqual(5);
      });

      it("don't let new jobs of a project starve an old one", async () => {
        expect(await turnsOf("old pt-PT", { project: "museum" }, (round) => `new${round}`, 20)).toBeGreaterThanOrEqual(5);
      });

      it("don't let new projects starve an old one", async () => {
        expect(await turnsOf("old pt-PT", {}, (round) => `new${round}`, 20)).toBeGreaterThanOrEqual(5);
      });

      it("don't go to one that leaves and comes back again and again", async () => {
        await begin({ slots: 3 });
        let running = await granted(background("first"));
        for (const who of ["hog", "a", "b"]) await background(who);
        const order: string[] = [];
        for (let round = 0; round < 12; round += 1) {
          await release(running);
          const who = world.woken.at(-1) ?? "";
          order.push(who);
          running = await granted(background(who));
          await world.capacity.leave({ jobId: "hog", locale: "pt-PT" });
          for (const again of ["hog", who]) await background(again);
          await world.advance(SECOND);
        }
        expect(order.filter((who) => who === "a pt-PT").length).toBeGreaterThanOrEqual(3);
        expect(order.filter((who) => who === "b pt-PT").length).toBeGreaterThanOrEqual(3);
      });

      it("leave nothing behind in the saved state for jobs that are gone", async () => {
        await begin({ slots: 3 });
        let size = 0;
        const sizeNow = async (): Promise<number> => {
          await world.rewriteState((state) => {
            size = JSON.stringify(state).length;
            return state;
          });
          return size;
        };
        const churn = async (from: number, to: number): Promise<void> => {
          for (let index = from; index < to; index += 1) {
            const running = await granted(background(`job-number-${index}`));
            await background(`next-number-${index}`);
            await release(running);
            await release(await granted(background(`next-number-${index}`)));
            await world.advance(10 * SECOND);
          }
        };
        await churn(0, 60);
        const early = await sizeNow();
        await churn(60, 240);
        expect(await sizeNow()).toBeLessThan(early * 1.5);
      });
    });

    describe("a crash", () => {
      it("at any step of a turn never lets more calls run than allowed, and everything frees itself", { timeout: 60_000 }, async () => {
        // The steps of one turn: ask, four more calls, give back.
        for (let step = 0; step <= 5; step += 1) {
          for (const when of ["before", "after"] as const) {
            await begin();
            await permits(5, (index) => background(`other${index}`));
            await permits(2, () => user());
            let turn: Permit | undefined;
            for (let at = 0; at <= step; at += 1) {
              await world.advance(SECOND);
              const operation = async (): Promise<void> => {
                if (at === 0) turn = await granted(background("job"));
                else if (at === 5) await release(turn as Permit);
                else await granted(world.capacity.renew(turn as Permit, 1));
              };
              if (at === step) await world.whileSavingFails(when, () => expect(operation()).rejects.toMatchObject(UNAVAILABLE));
              else await operation();
            }
            await world.restart();
            const free = (step === 0 && when === "before") || (step === 5 && when === "after") ? 1 : 0;
            const more = await Promise.all(Array.from({ length: 4 }, () => user()));
            expect(yes(more), `step ${step}, ${when} the save`).toHaveLength(free);
            await world.advance(PERMIT_MS);
            expect(await inUse()).toEqual({ immediate: 0, background: 0 });
          }
        }
      });

      it("several times in a row, with many callers at once, gives out nothing that isn't saved", async () => {
        await begin();
        for (const when of ["before", "after", "before", "after"] as const) {
          await world.whileSavingFails(when, async () => {
            const answers = await Promise.allSettled(
              Array.from({ length: 12 }, (_, index) => (index % 2 ? user() : background(`job${index}`))),
            );
            const running = answers.filter((answer) => answer.status === "fulfilled" && answer.value.granted);
            expect(running).toHaveLength(0);
          });
          await world.restart();
          const now = await inUse();
          expect(now.immediate + now.background).toBeLessThanOrEqual(8);
          expect(now.background).toBeLessThanOrEqual(6);
          await world.advance(10 * SECOND);
        }
        await world.advance(PERMIT_MS);
        expect(await inUse()).toEqual({ immediate: 0, background: 0 });
      });

      it("while a waiting user is served never gives a ninth permit", async () => {
        await begin();
        const held = await permits(8, () => user());
        const waiting = watched(user({ waitMs: 5 * MINUTE }));
        await status();
        await world.whileSavingFails("after", () => expect(release(held[0] as Permit)).rejects.toMatchObject(UNAVAILABLE));
        await world.restart();
        const more = yes([await user(), await user()]).length;
        // Seven calls still run: the eighth one's was given back.
        expect(7 + more + (waiting.answer?.granted ? 1 : 0)).toBeLessThanOrEqual(8);
      });
    });

    describe("giving back", () => {
      it("works once when the same release arrives ten times at the same moment", async () => {
        await begin();
        const [first] = await permits(8, () => user());
        const answers = await Promise.all(Array.from({ length: 10 }, () => release(first as Permit)));
        expect(answers.filter(Boolean)).toHaveLength(1);
        expect(await inUse()).toEqual({ immediate: 7, background: 0 });
      });

      it("never frees another permit or closes another pool, also with the wrong pool or an unknown id", async () => {
        await begin();
        const held = await permits(8, (index) => user({ model: index % 2 ? MODEL : OTHER_MODEL }));
        const first = held[0] as Permit;
        expect(await release({ ...first, id: `${first.id}x` })).toBe(false);
        expect(await inUse()).toEqual({ immediate: 8, background: 0 });
        expect(await release({ ...first, model: MODEL }, { retryAfterMs: MINUTE })).toBe(true);
        expect(await release(first)).toBe(false);
        expect((await inUse()).immediate).toBe(7);
        expect(await user({ model: OTHER_MODEL })).toMatchObject({ granted: false, reason: "provider" });
        await granted(user({ model: MODEL }));
        for (const permit of held.slice(1)) expect(await release(permit)).toBe(true);
      });

      it("can't move a turn's next call to another pool's limits", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 4 } } });
        const turn = await granted(background("job"));
        await granted(world.capacity.renew(turn, 1));
        await granted(world.capacity.renew(turn, 1));
        const answer = await world.capacity.renew({ ...turn, model: OTHER_MODEL }, 1);
        expect(answer).toMatchObject({ granted: false });
      });

      it("doesn't let 10 renewals at the same moment make a turn longer than 5 calls", async () => {
        await begin();
        const turn = await granted(background("job"));
        const answers = await Promise.all(Array.from({ length: 10 }, () => world.capacity.renew(turn, 1)));
        expect(yes(answers)).toHaveLength(4);
      });
    });

    describe("a provider's wait", () => {
      const closed = async (ms: number, model = MODEL): Promise<void> => {
        expect(await user({ model })).toEqual({ granted: false, reason: "provider", retryAfterMs: ms });
      };

      it("that a turn reports with its next call stops that call and everybody else's, also after a restart", async () => {
        await begin();
        const turn = await granted(background("job"));
        expect(await world.capacity.renew(turn, 1, { retryAfterMs: MINUTE })).toMatchObject({ granted: false, reason: "provider" });
        await world.restart();
        await closed(MINUTE);
        await granted(user({ model: OTHER_MODEL }));
        expect(await release(turn)).toBe(true);
      });

      it.each(["expired", "given back", "made all its calls"])("counts when it comes from a turn that has %s", async (how) => {
        await begin();
        const turn = await granted(background("job"));
        if (how === "expired") await world.advance(PERMIT_MS);
        if (how === "given back") await release(turn);
        if (how === "made all its calls") for (let call = 0; call < 4; call += 1) await granted(world.capacity.renew(turn, 1));
        expect(await world.capacity.renew(turn, 1, { retryAfterMs: MINUTE })).toMatchObject({ granted: false });
        await world.restart();
        await closed(MINUTE);
      });

      it("counts when it comes with a renewal that a limit refuses anyway", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 4 } } });
        const turn = await granted(background("job"));
        for (let call = 0; call < 2; call += 1) await granted(world.capacity.renew(turn, 1));
        expect(await world.capacity.renew(turn, 1, { retryAfterMs: 5 * MINUTE })).toMatchObject({ granted: false });
        await closed(5 * MINUTE);
      });

      it("that comes during an offer frees the slot for other pools and keeps the locale in line for an hour", async () => {
        await begin({ slots: 3 });
        const report = await granted(user());
        const running = await granted(background("running"));
        await background("next");
        await background("elsewhere", { model: OTHER_MODEL });
        await release(running);
        expect(world.woken).toEqual(["next pt-PT"]);
        await release(report, { retryAfterMs: HOUR });
        expect(await background("next")).toMatchObject({ granted: false, reason: "provider" });
        await world.advance(10 * SECOND);
        expect(world.woken).toContain("elsewhere pt-PT");
        await release(await granted(background("elsewhere", { model: OTHER_MODEL })));
        const wakesBefore = world.woken.length;
        await world.advance(HOUR);
        expect(world.woken.slice(wakesBefore)).toContain("next pt-PT");
        await granted(background("next"));
      });

      it("that arrives while users wait gives nobody a permit before it is over", async () => {
        await begin();
        const held = await permits(8, () => user());
        const short = watched(user({ waitMs: 10 * SECOND }));
        const long = watched(user({ waitMs: 2 * MINUTE }));
        await status();
        await release(held[0] as Permit, { retryAfterMs: MINUTE });
        await world.advance(10 * SECOND);
        await status();
        expect(short.answer).toMatchObject({ granted: false, reason: "provider" });
        await world.advance(50 * SECOND - 1);
        await status();
        expect(long.answer).toBeUndefined();
        await world.advance(1);
        await status();
        expect(long.answer).toMatchObject({ granted: true });
      });

      it.each([Number.NaN, -MINUTE, 0])("of %s ms neither closes a pool for good nor ends a wait that is on", async (retryAfterMs) => {
        await begin();
        const [first, second] = await permits(2, () => user());
        await release(first as Permit, { retryAfterMs: MINUTE });
        await release(second as Permit, { retryAfterMs }).catch(() => undefined);
        await world.restart();
        await closed(MINUTE);
        await world.advance(MINUTE);
        await granted(user());
      });
    });

    describe("a user who waits", () => {
      it("gets a slot whose permit ends exactly when the wait does", async () => {
        await begin();
        await permits(8, () => user());
        await world.advance(PERMIT_MS - 10 * SECOND);
        const waiting = watched(user({ waitMs: 10 * SECOND }));
        await status();
        await world.advance(10 * SECOND);
        await status();
        expect(waiting.answer).toMatchObject({ granted: true });
      });

      it("leaves no permit behind after giving up", async () => {
        await begin();
        const held = await permits(8, () => user());
        const short = watched(user({ waitMs: 5 * SECOND }));
        const middle = watched(user({ waitMs: 10 * SECOND }));
        const long = watched(user({ waitMs: MINUTE }));
        await status();
        expect((await status()).waiting.immediate).toBe(3);
        await world.advance(20 * SECOND);
        await status();
        expect([short.answer?.granted, middle.answer?.granted]).toEqual([false, false]);
        await release(held[0] as Permit);
        await status();
        expect(long.answer).toMatchObject({ granted: true });
        await release(held[1] as Permit);
        expect(await inUse()).toEqual({ immediate: 7, background: 0 });
        expect((await status()).waiting.immediate).toBe(0);
      });

      it("for tokens is told the time when enough of them are free, not when the first are", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        await release(await granted(user({ tokens: 400 })));
        await world.advance(30 * SECOND);
        await release(await granted(user({ tokens: 600 })));
        await world.advance(10 * SECOND);
        const refused = await user({ tokens: 500, waitMs: 40 * SECOND });
        expect(refused).toMatchObject({ granted: false, reason: "rate" });
        const retryAfterMs = refused.granted ? 0 : (refused.retryAfterMs ?? 0);
        expect(retryAfterMs).toBeGreaterThanOrEqual(50 * SECOND);
        expect(retryAfterMs).toBeLessThanOrEqual(53 * SECOND);
        await world.advance(retryAfterMs);
        await granted(user({ tokens: 500 }));
      });

      it("for a full pool holds up nobody who wants another one", async () => {
        await begin({ pools: { [MODEL]: { callsAtOnce: 4 }, [OTHER_MODEL]: {} } });
        const held = await permits(4, () => user());
        const waiting = watched(user({ waitMs: MINUTE }));
        await status();
        await granted(user({ model: OTHER_MODEL }));
        await granted(user({ model: OTHER_MODEL, waitMs: SECOND }));
        await granted(background("job", { model: OTHER_MODEL }));
        await release(held[0] as Permit);
        await status();
        expect(waiting.answer).toMatchObject({ granted: true });
      });

      it("is one of fifty who are served slot by slot, never more than 8 at once", async () => {
        await begin();
        const queue = Array.from({ length: 50 }, () => watched(user({ waitMs: 30 * MINUTE })));
        await status();
        let served = 0;
        for (let round = 0; round < 10 && served < 50; round += 1) {
          await status();
          const now = queue.flatMap((waiter) => (waiter.answer?.granted ? [waiter.answer.permit] : []));
          const fresh = now.slice(served);
          expect(fresh.length).toBeGreaterThan(0);
          expect(fresh.length).toBeLessThanOrEqual(8);
          served = now.length;
          await Promise.all(fresh.map((permit) => release(permit)));
          await status();
        }
        expect(queue.filter(({ answer }) => answer?.granted)).toHaveLength(50);
      });
    });

    describe("a pause", () => {
      it("that is switched on and off around an offer and restarts never puts the locale out of line", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        await background("next");
        await release(running);
        for (let round = 0; round < 5; round += 1) {
          await world.capacity.pause();
          await world.restart({ slots: 3 });
          await world.advance(20 * SECOND);
          const wakes = world.woken.length;
          await world.capacity.resume();
          await status();
          expect(world.woken.slice(wakes), `round ${round}`).toEqual(["next pt-PT"]);
        }
        await granted(background("next"));
      });

      it("of a day keeps the line", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        await background("next");
        await world.capacity.pause();
        await release(running);
        await world.advance(24 * HOUR);
        await world.restart({ slots: 3 });
        await world.capacity.resume();
        expect(world.woken).toEqual(["next pt-PT"]);
      });

      it("asked for at the same moment as many turns stops all that come after it", async () => {
        await begin();
        const [, ...answers] = await Promise.all([
          world.capacity.pause(),
          ...Array.from({ length: 10 }, (_, index) => background(`job${index}`)),
        ]);
        expect(yes(answers as CapacityAnswer[])).toHaveLength(0);
        await permits(8, () => user());
      });

      it.each(["before", "after"] as const)("whose save fails, %s it, is reported as it was saved", async (when) => {
        await begin();
        await world.whileSavingFails(when, () => expect(world.capacity.pause()).rejects.toMatchObject(UNAVAILABLE));
        await world.restart();
        const isPaused = (await status()).pausedSince !== undefined;
        expect(isPaused).toBe(when === "after");
        expect((await background("job")).granted).toBe(!isPaused);
      });

      it("still says background work is running when the saved state is from another version", async () => {
        await begin();
        await granted(background("job"));
        await world.capacity.pause();
        await world.rewriteState((state) => ({ ...state, version: 99 }));
        await world.advance(SECOND);
        expect(await status()).toMatchObject({ backgroundRunning: true });
      });
    });

    describe("waking", () => {
      it("happens for every slot that frees at the same moment", async () => {
        await begin();
        const turns = await permits(6, (index) => background(`job${index}`));
        for (let index = 0; index < 10; index += 1) await background(`next${index}`);
        await Promise.all(turns.map((turn) => release(turn)));
        await status();
        expect(new Set(world.woken).size).toBe(6);
      });

      it("happens for every slot whose permit ends", async () => {
        await begin();
        await permits(6, (index) => background(`job${index}`));
        for (let index = 0; index < 6; index += 1) await background(`next${index}`);
        await world.advance(PERMIT_MS);
        expect(new Set(world.woken).size).toBe(6);
      });

      it("that gets lost costs a bounded delay, although the process restarts every 3 seconds", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        for (const who of ["gone", "next"]) await background(who);
        await release(running);
        for (let time = 0; time < 30 * SECOND; time += 3 * SECOND) {
          await world.advance(3 * SECOND);
          await world.restart({ slots: 3 });
        }
        await world.advance(SECOND);
        expect(world.woken).toContain("next pt-PT");
      });

      it("that gets lost costs a bounded delay while users keep coming and going", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        for (const who of ["gone", "next"]) await background(who);
        await release(running);
        for (let time = 0; time < 11 * SECOND; time += SECOND) {
          await release(await granted(user()));
          await world.advance(SECOND);
        }
        expect(world.woken).toContain("next pt-PT");
      });

      it("that fails holds up nothing, and is tried again", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        await background("next");
        world.failWakes(true);
        expect(await release(running)).toBe(true);
        await granted(user());
        world.failWakes(false);
        await world.advance(30 * SECOND);
        expect(world.woken.length).toBeGreaterThan(1);
        await granted(background("next"));
      });

      it("never drops a locale that goes on asking between the offers it misses", async () => {
        await begin({ slots: 3 });
        let running = await granted(background("running"));
        for (const who of ["slow", "quick"]) await background(who);
        for (let round = 0; round < 6; round += 1) {
          const wakes = world.woken.length;
          await release(running);
          expect(world.woken.slice(wakes), `round ${round}`).toEqual(["slow pt-PT"]);
          // It comes too late: the slot has gone to the other one.
          await world.advance(10 * SECOND);
          running = await granted(background("quick"));
          for (const who of ["slow", "quick"]) expect(await background(who)).toMatchObject({ granted: false });
        }
      });
    });

    describe("changed limits", () => {
      it("shorter permits don't end the ones that run, and longer ones don't stretch them", async () => {
        await begin();
        await permits(8, () => user());
        await world.restart({ permitMs: 30 * SECOND });
        await world.advance(31 * SECOND);
        expect(await user()).toMatchObject({ granted: false });
        await world.restart({ permitMs: HOUR });
        await world.advance(PERMIT_MS - 31 * SECOND);
        await permits(8, () => user());
      });

      it("a lower pool limit keeps the running calls and lets no new one in until it holds", async () => {
        await begin({ pools: { [MODEL]: { callsAtOnce: 8 } } });
        const held = await permits(6, () => user());
        const lower = { pools: { [MODEL]: { callsAtOnce: 4, requestsPerMinute: 4 } } };
        await world.restart(lower);
        expect((await inUse()).immediate).toBe(6);
        await world.advance(MINUTE);
        for (const permit of held.slice(0, 2)) expect(await release(permit)).toBe(true);
        expect(await user()).toMatchObject({ granted: false });
        expect(await release(held[2] as Permit)).toBe(true);
        await granted(user());
        expect(await user()).toMatchObject({ granted: false });
      });
    });

    describe("a slot offered before the limits were lowered", () => {
      it.each([
        ["slots", { slots: 3 }],
        ["the pool's requests", { pools: { [MODEL]: { requestsPerMinute: 4 } } }],
      ])("starts no call over the new limit of %s", async (_, lower) => {
        await begin();
        const turns = await permits(6, (index) => background(`job${index}`));
        await background("next");
        await release(turns[0] as Permit);
        expect(world.woken).toEqual(["next pt-PT"]);
        await world.restart(lower);
        expect(await background("next")).toMatchObject({ granted: false });
      });
    });

    describe("saved state of another version", () => {
      it("frees up in the end although the process restarts again and again", async () => {
        await begin();
        await world.rewriteState(() => ({ version: 99 }));
        for (let round = 0; round < 4; round += 1) {
          await user();
          await world.advance(100 * SECOND);
          await world.restart();
        }
        await granted(user());
      });

      it("is honoured to its own end when that is further away than one permit", async () => {
        await begin();
        const first = await granted(user());
        const reservedUntil = first.expiresAt - PERMIT_MS + 10 * MINUTE;
        await world.rewriteState(() => ({ version: 99, reservedUntil }));
        await status();
        await world.advance(10 * MINUTE - 1);
        await world.restart();
        expect(await user()).toMatchObject({ granted: false });
        await world.advance(1);
        await granted(user());
      });

      it.each(["soon", null])("is as safe when its end says %j", async (reservedUntil) => {
        await begin();
        await world.rewriteState(() => ({ version: 99, reservedUntil }));
        expect(await user()).toMatchObject({ granted: false });
        await world.advance(PERMIT_MS - 1);
        expect(await background("job")).toMatchObject({ granted: false });
        await world.advance(1);
        await granted(user());
      });

      it("lets no release from before free a permit given out afterwards", async () => {
        await begin();
        const old = await permits(8, () => user());
        await world.rewriteState((state) => ({ ...state, version: 99 }));
        await status();
        await world.advance(PERMIT_MS);
        await permits(8, () => user());
        for (const permit of old) expect(await release(permit)).toBe(false);
        expect(await inUse()).toEqual({ immediate: 8, background: 0 });
      });
    });

    describe("the numbers for monitoring", () => {
      it("count a permit nobody gave back once, whatever restarts and late releases follow", async () => {
        await begin();
        const lost = await granted(user());
        const startedAt = lost.expiresAt - PERMIT_MS;
        await world.advance(PERMIT_MS);
        for (let round = 0; round < 3; round += 1) {
          await status();
          await world.restart();
        }
        await release(lost);
        await release(await granted(background("job")));
        await release(lost);
        await world.restart();
        expect(await status()).toMatchObject({
          blocked: { immediate: 1, background: 0 },
          lastGrantAt: { immediate: startedAt, background: startedAt + PERMIT_MS },
          inUse: { immediate: 0, background: 0 },
        });
      });

      it("say since when the longest waiting one does, also after it asked again and after a restart", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        const startedAt = running.expiresAt - PERMIT_MS;
        await background("first");
        await world.advance(30 * SECOND);
        await background("first");
        await background("second");
        await world.restart({ slots: 3 });
        const after = await status();
        expect(after.waiting).toEqual({ immediate: 0, background: 2 });
        expect(after.waitingSince).toBeGreaterThanOrEqual(startedAt);
        expect(after.waitingSince).toBeLessThan(startedAt + SECOND);
      });

      it("don't start the wait anew for one whose wake-up got lost", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        const startedAt = running.expiresAt - PERMIT_MS;
        await background("gone");
        await world.advance(30 * SECOND);
        await release(running);
        await world.advance(10 * SECOND);
        expect((await status()).waitingSince).toBeLessThan(startedAt + SECOND);
      });
    });

    describe("models that share a limit, under attack", () => {
      const both = [MODEL, OTHER_MODEL];

      // Each with the only limit that can hold it: 4 running calls are also 4 of the last minute, and then the answer is `rate`.
      it.each<{ what: string; limit: PoolLimits; reason: string; make: () => Promise<Permit[] | void>; isOver: boolean }>([
        {
          what: "calls of the last minute",
          limit: { requestsPerMinute: 4 },
          reason: "rate",
          make: () => permits(4, () => user({ model: OTHER_MODEL })),
          isOver: true,
        },
        {
          what: "running calls",
          limit: { callsAtOnce: 4 },
          reason: "busy",
          make: () => permits(4, () => user({ model: OTHER_MODEL })),
          isOver: false,
        },
        {
          what: "provider's wait",
          limit: {},
          reason: "provider",
          make: async () => void (await release(await granted(user({ model: OTHER_MODEL })), { retryAfterMs: 5 * MINUTE })),
          isOver: false,
        },
      ])("still count the $what of one that a typo puts in a second pool", async ({ limit, reason, make, isOver }) => {
        const shared = ["shared", { models: both, ...limit }] as const;
        // Whichever of the two pools comes first in the setting.
        for (const isSharedFirst of [true, false]) {
          const pools = (models: string[]) => {
            const entries = [shared, [THIRD_MODEL, { models }] as const];
            return { pools: Object.fromEntries(isSharedFirst ? entries : entries.toReversed()) };
          };
          await begin(pools([THIRD_MODEL]));
          for (const permit of (await make()) ?? []) if (isOver) await release(permit);
          await world.restart(pools([THIRD_MODEL, OTHER_MODEL]));
          expect(await user({ model: OTHER_MODEL })).toMatchObject({ granted: false, reason: "misconfigured" });
          // The first model is in one pool only, so it goes on, within that pool's limit.
          expect(await user(), `shared first: ${isSharedFirst}`).toMatchObject({ granted: false, reason });
        }
      });

      it("counts models with odd names like any other, and one that is listed twice only once", async () => {
        // From JSON, where `__proto__` is a key like any other. Each pool is named like a model of another one, or of none.
        const pools = JSON.parse(`{
          "__proto__": { "models": ["constructor", "", "constructor"], "requestsPerMinute": 4 },
          "constructor": { "models": ["__proto__", "hasOwnProperty"], "requestsPerMinute": 4 },
          "idle": { "models": [] }
        }`) as CapacityLimits["pools"];
        await begin({ pools });
        for (const model of ["constructor", "", "constructor", ""]) await release(await granted(user({ model })));
        await world.restart({ pools });
        for (const model of ["constructor", ""]) expect(await user({ model })).toMatchObject({ granted: false, reason: "rate" });
        await release(await granted(user({ model: "__proto__" })), { retryAfterMs: MINUTE });
        expect(await user({ model: "hasOwnProperty" })).toMatchObject({ granted: false, reason: "provider" });
        const { limits } = await status();
        for (const model of ["constructor", "", "__proto__"]) expect(checkLimits(limits).problemWith(model)).toBeUndefined();
        for (const model of ["toString", "valueOf", "idle"]) {
          expect(await user({ model })).toEqual({ granted: false, reason: "misconfigured" });
          expect(checkLimits(limits).problemWith(model)).toContain("is in no pool");
        }
        // Without pools the same names are only held by the slots.
        await begin();
        await release(await granted(user({ model: "__proto__" })), { retryAfterMs: MINUTE });
        await permits(8, () => user({ model: "constructor" }));
      });

      it.each([
        { what: "requests", limit: { requestsPerMinute: 8 }, tokens: 1 },
        { what: "tokens", limit: { tokensPerMinute: 800 }, tokens: 100 },
      ])("serves both kinds from the $what of a shared limit, whichever model each one calls", async ({ limit, tokens }) => {
        const limits = { pools: { shared: { models: both, ...limit } } };
        // Background work wants every call, on both models. Two users a minute don't wait at all.
        await begin(limits);
        const turns = new Map<string, Permit>();
        let calls = 0;
        for (let time = 0; time < 5 * MINUTE; time += 5 * SECOND) {
          for (let index = 0; index < 12; index += 1) {
            const held = turns.get(`job${index}`);
            const answer = held
              ? await world.capacity.renew(held, tokens)
              : await background(`job${index}`, { model: both[index % 2] as string, tokens });
            if (answer.granted) {
              calls += 1;
              turns.set(`job${index}`, answer.permit);
            } else if (held) {
              await release(held);
              turns.delete(`job${index}`);
            }
          }
          if (time % (30 * SECOND) === 0) await release(await granted(user({ model: both[(time / (30 * SECOND)) % 2] as string, tokens })));
          await world.advance(5 * SECOND);
        }
        expect(calls).toBe(6 * 5);
        // Now users want every call, on both models, and one job on the second model wants one too.
        await begin(limits);
        const served = [0];
        for (let time = 0; time < 12 * MINUTE; time += 5 * SECOND) {
          for (let index = 0; index < 3; index += 1) {
            const answer = await user({ model: both[index % 2] as string, tokens: 100 });
            if (answer.granted) await release(answer.permit);
          }
          const answer = await background("job", { model: OTHER_MODEL, tokens: 2 * tokens });
          if (answer.granted) {
            served.push(time);
            await release(answer.permit);
          }
          await world.advance(5 * SECOND);
        }
        const gaps = [...served, 12 * MINUTE].slice(1).map((time, index) => time - (served[index] ?? 0));
        expect(Math.max(...gaps)).toBeLessThanOrEqual(2 * MINUTE);
      });

      it("goes round the projects and their jobs, although they call different models of one pool", async () => {
        const limits = { pools: { shared: { models: both, callsAtOnce: 2 } } };
        const museum = { project: "museum" };
        const everybody: Record<string, Partial<Call>> = {
          "large pt-PT": museum,
          "large fr-FR": museum,
          "large de-DE": museum,
          "small ja-JP": { ...museum, model: OTHER_MODEL },
          "other ja-JP": { project: "bookshop", model: OTHER_MODEL },
        };
        await begin(limits);
        let running = await granted(background("first"));
        for (const [who, call] of Object.entries(everybody)) await background(who, call);
        const order: string[] = [];
        for (let round = 0; round < 24; round += 1) {
          await release(running);
          const who = world.woken.at(-1) ?? "";
          order.push(who.split(" ")[0] ?? "");
          if (round % 5 === 0) await world.restart(limits);
          running = await granted(background(who, everybody[who]));
          await background(who, everybody[who]);
          await world.advance(SECOND);
        }
        const count = (job: string) => order.filter((name) => name === job).length;
        expect([count("other"), count("small"), count("large")]).toEqual([12, 6, 6]);
      });

      it("gives every turn its 5 calls in a full shared limit, while users and fallbacks come at the same moment", async () => {
        await begin({ pools: { shared: { models: both, callsAtOnce: 8, requestsPerMinute: 200 } } });
        const model = (index: number) => ({ model: both[index % 2] as string });
        const turns = await permits(6, (index) => background(`job${index}`, model(index)));
        const users = await permits(2, (index) => user(model(index)));
        for (let index = 0; index < 6; index += 1) await background(`next${index}`, model(index));
        for (let call = 2; call <= 5; call += 1) {
          const answers = await Promise.all([
            ...turns.map((turn) => world.capacity.renew(turn, 1)),
            ...[0, 1].map((index) => user(model(index))),
            ...[0, 1].map((index) => background(`late${index}`, model(index))),
          ]);
          expect(answers.map(({ granted }) => granted)).toEqual([...turns.map(() => true), false, false, false, false]);
        }
        // Both users' calls fail and fall back to the other model, while others ask for the same two slots.
        const fallbacks = await Promise.all([
          ...users.map((permit) => release(permit)),
          ...[1, 0, 0, 1].map((index) => user(model(index))),
          background("late0", model(1)),
        ]);
        expect(yes(fallbacks.slice(2) as CapacityAnswer[])).toHaveLength(2);
        expect(await inUse()).toEqual({ immediate: 2, background: 6 });
      });

      it(
        "never passes a limit in force, however the pools change, with failed saves, offers, waits and late releases",
        {
          timeout: 120_000,
        },
        async () => {
          const seen = { immediate: 0, background: 0, renewed: 0, collected: 0, waits: 0, late: 0, failures: 0, regrouped: 0, refused: 0 };
          for (let seed = 1; seed <= Math.ceil(seeds / 2); seed += 1) await regroupings(seed, seen);
          expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(seeds / 4);
        },
      );

      async function regroupings(seed: number, seen: Record<string, number>): Promise<void> {
        const [a, b, c] = [MODEL, OTHER_MODEL, THIRD_MODEL] as const;
        const room = { callsAtOnce: 4, requestsPerMinute: 8, tokensPerMinute: 800 };
        type Setting = { slots?: number; slot?: number; pools?: Record<string, PoolLimits & { requestPerMinute?: number }> };
        /** `stopped` are the models that may not be called with the setting, by the ledger's own reading of it. */
        const settings: { limits: Setting; stopped: string[] }[] = [
          { limits: { pools: { one: { models: [a, b, c], ...room } } }, stopped: [] },
          { limits: { pools: { renamed: { models: [c, a, b], ...room } } }, stopped: [] },
          { limits: { slots: 6, pools: { [a]: room, [b]: room, [c]: {} } }, stopped: [] },
          { limits: { pools: { [a]: { models: [b], ...room }, [b]: { models: [a, c], ...room } } }, stopped: [] },
          { limits: { pools: { one: { models: [a, c], ...room } } }, stopped: [b] },
          { limits: { pools: { one: { models: [a, b], requestPerMinute: 8 }, [c]: room } }, stopped: [a, b] },
          { limits: { slot: 4, pools: { one: { models: [a, b, c], ...room } } }, stopped: [a, b, c] },
          { limits: { pools: undefined } as unknown as Setting, stopped: [a, b, c] },
        ];
        const random = randomFrom(seed);
        const pick = <T>(list: readonly T[]): T => list[random(list.length)] as T;
        const note = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1);
        let setting = pick(settings);
        const running = new Map<string, { permit: Permit; kind: CallKind }>();
        const gone: Permit[] = [];
        const calls: { model: string; kind: CallKind; at: number; tokens: number }[] = [];
        const waits = new Map<string, number>();
        const asked = new Map<string, Partial<Call>>();
        let fresh: (typeof calls)[number][] = [];
        let heard: { model: string; until: number }[] = [];
        let event = 0;

        const begun = (kind: CallKind, answer: CapacityAnswer, model: string, tokens: number, what: string = kind): boolean => {
          if (!answer.granted) {
            if (answer.reason === "misconfigured") {
              note("refused");
              expect(setting.stopped, `seed ${seed}, event ${event}: refused a model that is fine`).toContain(model);
            }
            return false;
          }
          note(what);
          const { permit } = answer;
          // Not one given back in the same burst: its renewal was answered first.
          if (gone.every(({ id }) => id !== permit.id)) running.set(permit.id, { permit, kind });
          const call = { model: permit.model, kind, at: Date.now(), tokens };
          calls.push(call);
          fresh.push(call);
          return true;
        };
        const give = async (permit: Permit, what?: string): Promise<void> => {
          const retryAfterMs = random(8) === 0 ? 1 + random(30 * SECOND) : undefined;
          running.delete(permit.id);
          await release(permit, { retryAfterMs });
          if (what) note(what);
          if (retryAfterMs === undefined) return;
          note("waits");
          heard.push({ model: permit.model, until: Date.now() + retryAfterMs });
        };
        const act = async (): Promise<void> => {
          const dice = random(100);
          const call = { model: pick([a, b, c]), tokens: random(300), project: `p${random(3)}` };
          const holder = pick([...running.values()]) as { permit: Permit; kind: CallKind } | undefined;
          const woken = pick(world.woken.slice(-3)) as string | undefined;
          if (dice < 20) begun("immediate", await user(call), call.model, call.tokens);
          else if (dice < 40) {
            const who = `j${random(4)} l${random(3)}`;
            asked.set(who, call);
            begun("background", await background(who, call), call.model, call.tokens);
          } else if (dice < 55 && woken !== undefined) {
            const own = { ...call, ...asked.get(woken) };
            if (begun("background", await background(woken, own), own.model, own.tokens)) note("collected");
          } else if (dice < 70 && holder?.kind === "background") {
            const answer = await world.capacity.renew(holder.permit, call.tokens);
            begun("background", answer, holder.permit.model, call.tokens, "renewed");
          } else if (dice < 90 && holder) {
            gone.push(holder.permit);
            await give(holder.permit);
          } else if (gone.length > 0) await give(pick(gone), "late");
        };
        /** Every call that just got a yes, against the limits in force and everything before it. */
        const check = (): void => {
          const now = Date.now();
          for (const [id, { permit }] of running) if (permit.expiresAt <= now) running.delete(id);
          const { limits, stopped } = setting;
          const slots = limits.slots ?? 8;
          const most = (what: string, value: number, limit: number) =>
            expect(value, `seed ${seed}, event ${event}: ${what}`).toBeLessThanOrEqual(limit);
          for (const call of fresh) {
            expect(stopped, `seed ${seed}, event ${event}: a call to a stopped model`).not.toContain(call.model);
            const [name, pool] = Object.entries(limits.pools ?? {}).find(([name, { models = [name] }]) => models.includes(call.model)) as [
              string,
              PoolLimits,
            ];
            const members = pool.models ?? [name];
            const isBackground = call.kind === "background";
            const out = [...running.values()];
            const inPool = out.filter(({ permit }) => members.includes(permit.model));
            const lastMinute = calls.filter(({ model, at }) => members.includes(model) && at > now - MINUTE);
            const sum = (list: typeof calls) => list.reduce((total, { tokens }) => total + tokens, 0);
            /** For background work, only its own, against what users don't keep. */
            const hold = (what: string, limit: number | undefined, all: number, own: number) => {
              if (limit === undefined) return;
              most(what, all, limit);
              if (isBackground) most(`background ${what}`, own, limit - Math.ceil(limit / 4));
            };
            hold("slots", slots, out.length, out.filter(({ kind }) => kind === "background").length);
            hold("calls at once", pool.callsAtOnce, inPool.length, inPool.filter(({ kind }) => kind === "background").length);
            const ofBackground = lastMinute.filter(({ kind }) => kind === "background");
            hold("requests", pool.requestsPerMinute, lastMinute.length, ofBackground.length);
            hold("tokens", pool.tokensPerMinute, sum(lastMinute), sum(ofBackground));
            most("a call during a provider's wait, ms left", Math.max(0, ...members.map((model) => (waits.get(model) ?? 0) - now)), 0);
          }
          // Only now: in one burst, a call can get its yes before a wait is reported.
          for (const { model, until } of heard) waits.set(model, Math.max(waits.get(model) ?? 0, until));
          fresh = [];
          heard = [];
        };
        const burst = async (): Promise<void> => {
          const answers = await Promise.allSettled(Array.from({ length: 1 + random(4) }, act));
          for (const answer of answers)
            if (answer.status === "rejected" && (answer.reason as Error).name !== UNAVAILABLE.name) throw answer.reason;
        };
        const failing = async (): Promise<void> => {
          note("failures");
          await world.whileSavingFails(random(2) ? "before" : "after", burst);
        };

        await begin(setting.limits as Partial<CapacityLimits>);
        for (event = 0; event < 100; event += 1) {
          const dice = random(100);
          if (dice < 60) await burst();
          else if (dice < 66) await failing();
          else if (dice < 80) {
            note("regrouped");
            setting = pick(settings);
            await world.restart(setting.limits as Partial<CapacityLimits>);
            if (random(3) === 0) await failing();
          } else await world.advance(random((random(6) === 0 ? 90 : 12) * SECOND));
          check();
        }

        // After all of that, and a correct setting, nothing stays blocked.
        await world.restart((settings[0] as (typeof settings)[number]).limits as Partial<CapacityLimits>);
        await world.advance(10 * MINUTE);
        const { inUse: left, waiting } = await status();
        expect({ left, waiting }, `seed ${seed}`).toEqual({
          left: { immediate: 0, background: 0 },
          waiting: { immediate: 0, background: 0 },
        });
        for (const model of [a, b, c]) {
          await release(await granted(user({ model })));
          await release(await granted(background("afterwards", { model })));
        }
      }
    });

    it(
      "never goes over a limit with users who wait, callers at the same moment, two pools, failed saves and restarts",
      { timeout: 120_000 },
      async () => {
        const seen = { immediate: 0, background: 0, waited: 0, renewed: 0, failures: 0, restarts: 0 };
        for (let seed = 1; seed <= seeds; seed += 1) await randomBursts(seed, seen);
        expect(Math.min(...Object.values(seen))).toBeGreaterThan(seeds / 2);
      },
    );

    async function randomBursts(seed: number, seen: Record<string, number>): Promise<void> {
      const limits = {
        pools: {
          [MODEL]: { callsAtOnce: 5, requestsPerMinute: 16 },
          [OTHER_MODEL]: { requestsPerMinute: 24, tokensPerMinute: 4_000 },
        },
      };
      const random = randomFrom(seed);
      const note = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1);
      type Held = { permit: Permit; kind: "immediate" | "background"; from: number; until: number; isOver?: boolean };
      const held: Held[] = [];
      /** Every call with a yes, as the providers see them. */
      const calls: { model: string; kind: string; at: number; tokens: number }[] = [];
      const closed: { model: string; from: number; until: number }[] = [];

      const take = (answer: CapacityAnswer, kind: Held["kind"], tokens: number): void => {
        if (!answer.granted) return;
        const { permit } = answer;
        const at = permit.expiresAt - PERMIT_MS;
        note(kind);
        held.push({ permit, kind, from: at, until: permit.expiresAt });
        calls.push({ model: permit.model, kind, at, tokens });
      };
      const running = () => held.filter(({ until }) => until > Date.now());
      const act = async (): Promise<void> => {
        const dice = random(100);
        const model = random(2) ? MODEL : OTHER_MODEL;
        const tokens = random(600);
        const holder = running()[random(running().length)];
        if (dice < 30) {
          take(await background(`j${random(5)} l${random(4)}`, { model, tokens, project: `p${random(3)}` }), "background", tokens);
        } else if (dice < 45) {
          take(await user({ model, tokens }), "immediate", tokens);
        } else if (dice < 55) {
          await user({ model, tokens, waitMs: 1 + random(2 * MINUTE) }).then(
            (answer) => {
              if (answer.granted) note("waited");
              take(answer, "immediate", tokens);
            },
            () => undefined,
          );
        } else if (dice < 68 && holder?.kind === "background") {
          const answer = await world.capacity.renew(holder.permit, tokens);
          if (answer.granted) {
            note("renewed");
            if (!holder.isOver) holder.until = Math.max(holder.until, answer.permit.expiresAt);
            calls.push({ model: holder.permit.model, kind: "background", at: answer.permit.expiresAt - PERMIT_MS, tokens });
          }
        } else if (dice < 90 && holder) {
          holder.until = Date.now();
          holder.isOver = true;
          const retryAfterMs = random(10) === 0 ? 1 + random(30 * SECOND) : undefined;
          await release(holder.permit, { retryAfterMs });
          if (retryAfterMs !== undefined) closed.push({ model: holder.permit.model, from: Date.now(), until: Date.now() + retryAfterMs });
        } else {
          await world.capacity.leave({ jobId: `j${random(5)}`, locale: `l${random(4)}` });
        }
      };
      /** Waiting users settle later, so nothing here awaits them. */
      const burst = async (): Promise<void> => {
        for (let index = random(5); index >= 0; index -= 1) void act().catch(() => undefined);
        await status().catch(() => undefined);
      };

      await begin(limits);
      for (let event = 0; event < 80; event += 1) {
        const dice = random(100);
        if (dice < 60) await burst();
        else if (dice < 68) {
          note("failures");
          await world.whileSavingFails(random(2) ? "before" : "after", () =>
            Promise.allSettled([user(), background("j0 l0"), world.capacity.pause(), world.capacity.resume()]),
          );
          if (random(2)) await world.restart(limits);
        } else if (dice < 72) {
          note("restarts");
          await world.restart(limits);
        } else {
          await world.capacity.resume();
          await world.advance(random((random(5) === 0 ? 90 : 10) * SECOND));
        }
        await status();
      }

      const overlapping = (time: number, matches: (held: Held) => boolean): number =>
        held.filter((other) => other.from <= time && other.until > time && matches(other)).length;
      for (const { from } of held) {
        expect(
          overlapping(from, () => true),
          `seed ${seed}: slots`,
        ).toBeLessThanOrEqual(8);
        expect(
          overlapping(from, ({ kind }) => kind === "background"),
          `seed ${seed}: background slots`,
        ).toBeLessThanOrEqual(6);
        expect(
          overlapping(from, ({ permit }) => permit.model === MODEL),
          `seed ${seed}: calls at once`,
        ).toBeLessThanOrEqual(5);
      }
      for (const call of calls) {
        const minute = calls.filter(({ model, at }) => model === call.model && at <= call.at && at > call.at - MINUTE);
        expect(minute.length, `seed ${seed}: requests`).toBeLessThanOrEqual(call.model === MODEL ? 16 : 24);
        if (call.model === OTHER_MODEL)
          expect(
            minute.reduce((sum, { tokens }) => sum + tokens, 0),
            `seed ${seed}: tokens`,
          ).toBeLessThanOrEqual(4_000);
        const during = closed.filter(({ model, from, until }) => model === call.model && call.at > from && call.at < until);
        expect(during, `seed ${seed}: a call during a provider's wait`).toHaveLength(0);
      }

      await world.capacity.resume();
      await world.advance(2 * MINUTE + PERMIT_MS);
      await world.advance(PERMIT_MS);
      expect(await inUse(), `seed ${seed}`).toEqual({ immediate: 0, background: 0 });
    }
  });
}
