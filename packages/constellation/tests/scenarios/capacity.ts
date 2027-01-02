// Web APIs only: tests/capacity.test.ts runs this on the source with SQLite, and tests/workerd/capacity.test.ts on the built package
// with its Durable Object. Time is the test's own on both.
import { describe, expect, it, vi } from "vitest";

import {
  type Call,
  type CallKind,
  type Capacity,
  type CapacityAnswer,
  type CapacityLimits,
  type Permit,
  type PoolLimits,
  checkLimits,
} from "../../src/capacity/capacity.js";
import { randomFrom } from "../fixtures.js";

export interface CapacityWorld {
  capacity: Capacity;
  /** Every wake-up so far, as "job locale". */
  woken: string[];
  /** Moves the clock, and runs what is due on the way at its own time. */
  advance(ms: number): Promise<void>;
  /** Loses everything in memory, as a crash or a deploy does. */
  restart(limits?: Partial<CapacityLimits>): Promise<void>;
  /** Makes saving fail during `operation`: before anything is saved, or after everything was. */
  whileSavingFails(when: "before" | "after", operation: () => Promise<unknown>): Promise<void>;
  /** Makes every wake-up throw, after it was noted in `woken`. */
  failWakes(isFailing: boolean): void;
  /** Changes the saved state, with nothing in memory. */
  rewriteState(change: (state: Record<string, unknown>) => unknown): Promise<void>;
}

export type StartCapacity = (limits: Partial<CapacityLimits>) => Promise<CapacityWorld>;

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const PERMIT_MS = 165 * SECOND;
const MODEL = "workers-ai/model-a/main-key";
const OTHER_MODEL = "workers-ai/model-b/main-key";
const THIRD_MODEL = "workers-ai/model-c/main-key";
const UNAVAILABLE = { name: "CapacityUnavailableError", retriable: true };

export function defineCapacityScenario(start: StartCapacity, where: string, seeds: number): void {
  describe(`shared capacity ${where}`, () => {
    let world: CapacityWorld;

    const begin = async (limits: Partial<CapacityLimits> = {}): Promise<void> => {
      world = await start(limits);
    };
    const user = (call: Partial<Call> & { waitMs?: number } = {}) =>
      world.capacity.acquireImmediate({ model: MODEL, project: "bookshop", tokens: 1, waitMs: 0, ...call });
    /** `who` is "job locale". Each job is in a project of its own, unless the call names one. */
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
    const inUse = async () => (await world.capacity.status()).inUse;
    /** Lets what was asked before take effect, for callers that wait. */
    const settle = () => world.capacity.status();

    describe("the users' share", () => {
      it("keeps 2 of 8 slots free of background work, however much of it waits", async () => {
        await begin();
        const answers = await Promise.all(Array.from({ length: 30 }, (_, index) => background(`job${index}`)));
        expect(answers.filter((answer) => answer.granted)).toHaveLength(6);
        await permits(2, () => user());
        expect(await inUse()).toEqual({ immediate: 2, background: 6 });
        expect(await user()).toEqual({ granted: false, reason: "busy" });
      });

      it("keeps a quarter of a pool's own calls at once free too", async () => {
        await begin({ pools: { [MODEL]: { callsAtOnce: 4 }, [OTHER_MODEL]: {} } });
        const answers = await Promise.all(Array.from({ length: 10 }, (_, index) => background(`job${index}`)));
        expect(answers.filter((answer) => answer.granted)).toHaveLength(3);
        await granted(user());
        expect(await user()).toEqual({ granted: false, reason: "busy" });
        await granted(user({ model: OTHER_MODEL }));
      });

      it.each([
        { what: "requests", limits: { requestsPerMinute: 8 }, tokens: 1 },
        { what: "tokens", limits: { tokensPerMinute: 800 }, tokens: 100 },
      ])("keeps a quarter of the $what per minute under endless background demand", async ({ limits, tokens }) => {
        await begin({ pools: { [MODEL]: limits } });
        const started: { at: number; kind: string }[] = [];
        let now = 0;
        const turns = new Map<string, Permit>();
        for (; now < 10 * MINUTE; now += 5 * SECOND) {
          // Every job wants its next call at once, in a new turn or in the one it has.
          for (let index = 0; index < 12; index += 1) {
            const who = `job${index}`;
            const permit = turns.get(who);
            const answer = permit ? await world.capacity.renew(permit, tokens) : await background(who, { tokens });
            if (answer.granted) {
              started.push({ at: now, kind: "background" });
              turns.set(who, answer.permit);
            } else if (permit) {
              await world.capacity.release(permit);
              turns.delete(who);
            }
          }
          // Two users a minute, who don't wait at all.
          if (now % (30 * SECOND) === 0) {
            await world.capacity.release(await granted(user({ tokens })));
            started.push({ at: now, kind: "immediate" });
          }
          await world.advance(5 * SECOND);
          const lastMinute = started.filter(({ at }) => at > now - MINUTE);
          expect(lastMinute.length).toBeLessThanOrEqual(8);
          expect(lastMinute.filter(({ kind }) => kind === "background").length).toBeLessThanOrEqual(6);
        }
        expect(started.filter(({ kind }) => kind === "background")).toHaveLength(6 * 10);
      });

      it("doesn't let a turn go on past the limits per minute", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 4 } } });
        const permit = await granted(background("job"));
        await granted(world.capacity.renew(permit, 1));
        await granted(world.capacity.renew(permit, 1));
        expect(await world.capacity.renew(permit, 1)).toMatchObject({ granted: false, reason: "rate" });
        await granted(user());
      });

      it("counts what a call really used when that is more than its estimate", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        await world.capacity.release(await granted(user({ tokens: 100 })), { tokens: 900 });
        expect(await user({ tokens: 101 })).toMatchObject({ granted: false, reason: "rate" });
        await granted(user({ tokens: 100 }));
      });

      it("takes back an offered slot when another call turns out larger than its estimate", async () => {
        await begin({ slots: 4, pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        await world.capacity.release(await granted(user({ tokens: 450 })));
        const estimated = await granted(background("estimated", { tokens: 100 }));
        const small = await granted(background("small"));
        await background("next", { tokens: 350 });
        await world.capacity.release(small);
        expect(world.woken).toEqual(["next pt-PT"]);
        await world.capacity.release(estimated, { tokens: 200 });
        expect(await background("next", { tokens: 350 })).toMatchObject({ granted: false, reason: "rate" });
      });

      it("counts every call of a minute with hundreds of them", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 300 } } });
        for (let call = 0; call < 300; call += 1) {
          await world.capacity.release(await granted(user()));
          if (call % 10 === 0) await world.advance(100);
        }
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
        await world.advance(MINUTE - 3 * SECOND - 1);
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
        await world.advance(4 * SECOND);
        await permits(8, () => user());
      });

      it("makes background work wait for a user's large call, apart from its own share", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        for (let index = 0; index < 7; index += 1) {
          await world.capacity.release(await granted(background(`job${index}`, { tokens: 100 })));
          await world.advance(SECOND);
        }
        const large = user({ tokens: 500, waitMs: MINUTE });
        await settle();
        expect(await background("more", { tokens: 50 })).toMatchObject({ granted: false, reason: "rate" });
        await world.advance(MINUTE);
        await granted(large);
      });
    });

    describe("background work under users who never stop", () => {
      it("gets the next free slot when it has none, and keeps one at a time", async () => {
        await begin();
        const held = await permits(8, () => user());
        const queue = Array.from({ length: 6 }, () => user({ waitMs: 10 * MINUTE }));
        expect(await background("job")).toEqual({ granted: false, reason: "busy" });
        for (let round = 0; round < 3; round += 1) {
          await world.capacity.release(held.shift() as Permit);
          expect(world.woken).toHaveLength(round + 1);
          const turn = await granted(background("job"));
          await background("job next");
          await world.capacity.release(held.shift() as Permit);
          // That one went to a user: background work has its slot.
          held.push(await granted(queue.shift() as Promise<CapacityAnswer>));
          expect(await inUse()).toEqual({ immediate: 7, background: 1 });
          await world.capacity.leave({ jobId: "job", locale: "next" });
          await world.capacity.release(turn);
          held.push(await granted(queue.shift() as Promise<CapacityAnswer>));
          expect(await background("job")).toEqual({ granted: false, reason: "busy" });
        }
      });

      it.each([
        { what: "requests", limits: { requestsPerMinute: 8 }, tokens: 1 },
        { what: "tokens", limits: { tokensPerMinute: 800 }, tokens: 200 },
      ])("gets a call at least every two minutes when users want all $what", async ({ limits, tokens }) => {
        await begin({ pools: { [MODEL]: limits } });
        const calls = [0];
        for (let time = 0; time < 12 * MINUTE; time += 5 * SECOND) {
          for (let index = 0; index < 3; index += 1) {
            const answer = await user({ tokens: 100 });
            if (answer.granted) await world.capacity.release(answer.permit);
          }
          const answer = await background("job", { tokens });
          if (answer.granted) {
            calls.push(time);
            await world.capacity.release(answer.permit);
          }
          await world.advance(5 * SECOND);
        }
        const gaps = [...calls, 12 * MINUTE].slice(1).map((time, index) => time - (calls[index] ?? 0));
        expect(Math.max(...gaps)).toBeLessThanOrEqual(2 * MINUTE);
      });

      it("lets users have every slot while none waits", async () => {
        await begin();
        await permits(8, () => user());
      });
    });

    describe("calls that don't fit in one minute together", () => {
      /** The longest wait of each kind in half an hour, while two users and two locales want their next call right after each one. */
      const longestWaits = async (tokensOf: (kind: CallKind) => number): Promise<Record<CallKind, number>> => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        const longest = { immediate: 0, background: 0 };
        let now = 0;
        const note = (kind: CallKind, since: number): void => void (longest[kind] = Math.max(longest[kind], now - since));
        const users = [0, 1].map(() => ({ since: 0, isWaiting: false }));
        const locales = ["a", "b"].map((who) => ({ who, since: 0, tokens: tokensOf("background") }));
        for (; now < 30 * MINUTE; now += 5 * SECOND) {
          for (const one of users.filter(({ isWaiting }) => !isWaiting)) {
            Object.assign(one, { since: now, isWaiting: true });
            void user({ tokens: tokensOf("immediate"), waitMs: 60 * MINUTE })
              .then(async (answer) => {
                await world.capacity.release(await granted(Promise.resolve(answer)));
                note("immediate", one.since);
                one.isWaiting = false;
              })
              .catch(() => undefined);
          }
          for (const locale of locales) {
            const answer = await background(locale.who, { tokens: locale.tokens });
            if (!answer.granted) continue;
            await world.capacity.release(answer.permit);
            note("background", locale.since);
            Object.assign(locale, { since: now, tokens: tokensOf("background") });
          }
          await world.advance(5 * SECOND);
          await settle();
        }
        for (const { since } of users) note("immediate", since);
        for (const { since } of locales) note("background", since);
        return longest;
      };

      it.each([
        { immediate: 500, background: 700 },
        { immediate: 900, background: 50 },
        { immediate: 1_000, background: 750 },
      ])("take turns: users with $immediate tokens and background work with $background", async (sizes) => {
        const longest = await longestWaits((kind) => sizes[kind]);
        expect(Math.max(longest.immediate, longest.background)).toBeLessThan(6 * MINUTE);
      });

      it("make a user wait for background work's turn, without a refusal", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        await world.capacity.release(await granted(user({ tokens: 400 })));
        await background("next", { tokens: 700 });
        const waiting = user({ tokens: 500, waitMs: 3 * MINUTE });
        expect((await world.capacity.status()).waiting).toEqual({ immediate: 1, background: 1 });
        await world.advance(MINUTE);
        await world.capacity.release(await granted(background("next", { tokens: 700 })));
        expect((await world.capacity.status()).waiting).toEqual({ immediate: 1, background: 0 });
        await world.advance(MINUTE);
        await granted(waiting);
      });

      it("never keep anybody waiting for long, whatever their sizes", { timeout: 60_000 }, async () => {
        for (let seed = 1; seed <= Math.ceil(seeds / 20); seed += 1) {
          const random = randomFrom(seed);
          const longest = await longestWaits((kind) => 1 + random(kind === "immediate" ? 1_000 : 750));
          expect(Math.max(longest.immediate, longest.background), `seed ${seed}`).toBeLessThan(6 * MINUTE);
        }
      });
    });

    describe("turns", () => {
      /** The order in which `everybody`, who always wants another turn, gets the one background slot. */
      const orderOf = async (everybody: Record<string, Partial<Call>>, rounds: number, restarts = false): Promise<string[]> => {
        const limits = { slots: 3 };
        await begin(limits);
        let running = await granted(background("first"));
        for (const [who, call] of Object.entries(everybody)) await background(who, call);
        const order: string[] = [];
        for (let round = 0; round < rounds; round += 1) {
          await world.capacity.release(running);
          const who = world.woken.at(-1) ?? "";
          order.push(who);
          if (restarts) await world.restart(limits);
          running = await granted(background(who, everybody[who]));
          await background(who, everybody[who]);
          await world.advance(SECOND);
        }
        expect(world.woken).toHaveLength(rounds);
        return order;
      };

      it.each([false, true])("go round the projects, then the jobs, then the locales (restarts: %s)", async (restarts) => {
        const museum = { project: "museum" };
        const everybody = {
          "large pt-PT": museum,
          "large fr-FR": museum,
          "large de-DE": museum,
          "small ja-JP": museum,
          "other ja-JP": { project: "bookshop" },
        };
        const order = await orderOf(everybody, 24, restarts);
        const count = (start: string) => order.filter((who) => who.startsWith(start)).length;
        expect(order.slice(0, 4)).toEqual(["large pt-PT", "other ja-JP", "small ja-JP", "other ja-JP"]);
        expect([count("other"), count("small"), count("large")]).toEqual([12, 6, 6]);
        expect([count("large pt-PT"), count("large fr-FR"), count("large de-DE")]).toEqual([2, 2, 2]);
      });

      it("give every target locale of a job its turn before any gets a second one", async () => {
        const locales = Array.from({ length: 40 }, (_, index) => `job l${index}`);
        const order = await orderOf(Object.fromEntries(locales.map((who) => [who, {}])), 80);
        expect(order).toEqual([...locales, ...locales]);
      });

      it("come round in a pool, whatever the same project does in another one", async () => {
        await begin({ slots: 4, pools: { [MODEL]: { callsAtOnce: 2 }, [OTHER_MODEL]: { callsAtOnce: 2 } } });
        const elsewhere = () => background("elsewhere", { project: "museum", model: OTHER_MODEL });
        let other = await granted(elsewhere());
        let running = await granted(background("rival"));
        await background("waiting", { project: "museum" });
        for (let round = 0; round < 5 && !world.woken.includes("waiting pt-PT"); round += 1) {
          await elsewhere();
          await world.capacity.release(other);
          other = await granted(elsewhere());
          await world.advance(SECOND);
          await background("rival");
          await world.capacity.release(running);
          if (world.woken.at(-1) === "rival pt-PT") running = await granted(background("rival"));
        }
        expect(world.woken).toContain("waiting pt-PT");
      });

      it("come round for every locale, whatever the projects, jobs and pools are", { timeout: 60_000 }, async () => {
        for (let seed = 1; seed <= Math.ceil(seeds / 20); seed += 1) {
          const random = randomFrom(seed);
          await begin({ slots: 5, pools: { [MODEL]: { callsAtOnce: 3 }, [OTHER_MODEL]: { callsAtOnce: 3 }, [THIRD_MODEL]: {} } });
          const models = [MODEL, OTHER_MODEL, THIRD_MODEL];
          const locales = Array.from({ length: 9 }, (_, index) => {
            const job = random(5);
            return {
              who: `job${job} locale${index}`,
              call: { project: `project${job % 3}`, model: models[random(3)] ?? MODEL },
              since: 0,
              endsAt: 0,
              permit: undefined as Permit | undefined,
            };
          });
          let longest = 0;
          for (let now = 0; now < 40 * MINUTE; now += 5 * SECOND) {
            for (const locale of locales) {
              if (locale.permit && now < locale.endsAt) continue;
              const { permit } = locale;
              if (permit) locale.since = now;
              const answer = await background(locale.who, locale.call);
              if (permit) await world.capacity.release(permit);
              locale.permit = answer.granted ? answer.permit : undefined;
              longest = Math.max(longest, now - locale.since);
              locale.endsAt = now + (1 + random(4)) * 5 * SECOND;
            }
            await world.advance(5 * SECOND);
          }
          // One slot for three projects, two jobs and six locales, about 15 seconds each, is the longest fair round.
          expect(longest, `seed ${seed}`).toBeLessThan(10 * MINUTE);
        }
      });

      it("end after 5 calls", async () => {
        await begin();
        const permit = await granted(background("job"));
        for (let call = 2; call <= 5; call += 1) await granted(world.capacity.renew(permit, 1));
        expect(await world.capacity.renew(permit, 1)).toEqual({ granted: false, reason: "ended" });
        expect(await world.capacity.release(permit)).toBe(true);
      });

      it("last as long after a wake-up as without one", async () => {
        await begin({ slots: 3, permitMs: 5 * SECOND });
        const running = await granted(background("running"));
        await background("next");
        await world.capacity.release(running);
        const { expiresAt } = await granted(background("next"));
        expect(expiresAt).toBe((await granted(user())).expiresAt);
      });

      it("aren't lost by asking again, and one user call is one permit", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        for (const who of ["a", "b", "a"]) await background(who);
        await world.capacity.release(running);
        expect(world.woken).toEqual(["a pt-PT"]);
        expect(await world.capacity.renew(await granted(user()), 1)).toEqual({ granted: false, reason: "ended" });
      });

      it("don't let small calls overtake a large one of the same pool for good, and don't hold up other pools", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 }, [OTHER_MODEL]: {} } });
        const small = () => background("small", { tokens: 100 });
        for (let index = 0; index < 5; index += 1) await world.capacity.release(await granted(small()));
        expect(await background("large", { tokens: 700 })).toMatchObject({ granted: false, reason: "rate" });
        // It joined behind the others, who each get one more turn.
        await world.capacity.release(await granted(small()));
        expect(await small()).toMatchObject({ granted: false });
        await granted(background("elsewhere", { model: OTHER_MODEL }));
        await world.advance(MINUTE);
        expect(world.woken).toEqual(["large pt-PT"]);
      });

      it("refuse a call that could never fit, and take its locale out of line", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        expect(await background("job", { tokens: 751 })).toEqual({ granted: false, reason: "too-large" });
        expect(await user({ tokens: 1_001, waitMs: SECOND })).toEqual({ granted: false, reason: "too-large" });
        await granted(user({ tokens: 1_000 }));
        expect((await world.capacity.status()).waiting).toEqual({ immediate: 0, background: 0 });
      });
    });

    describe("a crash", () => {
      it("before the save gives out nothing and takes nothing", async () => {
        await begin();
        await world.whileSavingFails("before", () => expect(background("job")).rejects.toMatchObject(UNAVAILABLE));
        await world.whileSavingFails("before", () => expect(user({ waitMs: SECOND })).rejects.toMatchObject(UNAVAILABLE));
        await world.restart();
        expect(await inUse()).toEqual({ immediate: 0, background: 0 });
      });

      it("after the save keeps the slot taken until the permit would have ended, and no longer", async () => {
        await begin();
        await world.whileSavingFails("after", () => expect(user()).rejects.toMatchObject(UNAVAILABLE));
        await world.restart();
        expect(await inUse()).toEqual({ immediate: 1, background: 0 });
        await permits(7, () => user());
        expect(await user()).toMatchObject({ granted: false });
        await world.advance(PERMIT_MS);
        await granted(user());
      });

      it("after the grant leaves every permit as it was, and no restart makes it last longer", async () => {
        await begin();
        await permits(6, (index) => background(`job${index}`));
        await permits(2, () => user());
        for (let round = 0; round < 4; round += 1) {
          await world.restart();
          expect(await user()).toMatchObject({ granted: false, reason: "busy" });
          expect(await background("more")).toMatchObject({ granted: false, reason: "busy" });
          await world.advance(PERMIT_MS / 4 - (round === 3 ? 1 : 0));
        }
        expect(await inUse()).toEqual({ immediate: 2, background: 6 });
        await world.advance(1);
        expect(await inUse()).toEqual({ immediate: 0, background: 0 });
        expect((await world.capacity.status()).blocked).toEqual({ immediate: 2, background: 6 });
      });

      it.each(["before", "after"] as const)("during a renewal, %s its save, never frees the slot early", async (when) => {
        await begin();
        const permit = await granted(background("job"));
        await world.advance(100 * SECOND);
        await world.whileSavingFails(when, () => expect(world.capacity.renew(permit, 1)).rejects.toMatchObject(UNAVAILABLE));
        await world.restart();
        await world.advance(PERMIT_MS - 100 * SECOND - 1);
        expect(await inUse()).toEqual({ immediate: 0, background: 1 });
        await world.advance(1);
        expect(await inUse()).toEqual({ immediate: 0, background: when === "before" ? 0 : 1 });
        await world.advance(100 * SECOND);
        expect(await inUse()).toEqual({ immediate: 0, background: 0 });
      });

      it("after a renewal keeps the later end", async () => {
        await begin();
        const permit = await granted(background("job"));
        await world.advance(100 * SECOND);
        const renewed = await granted(world.capacity.renew(permit, 1));
        expect(renewed.expiresAt - permit.expiresAt).toBe(100 * SECOND);
        await world.restart();
        await world.advance(PERMIT_MS - 1);
        expect(await inUse()).toEqual({ immediate: 0, background: 1 });
        await world.advance(1);
        expect(await world.capacity.renew(permit, 1)).toEqual({ granted: false, reason: "ended" });
      });

      it("doesn't forget the calls of the last minute", async () => {
        const limits = { pools: { [MODEL]: { requestsPerMinute: 4 } } };
        await begin(limits);
        for (let call = 0; call < 4; call += 1) await world.capacity.release(await granted(user()));
        await world.restart(limits);
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
      });

      it("turns away users who wait, and gives them no permit afterwards", async () => {
        await begin();
        const held = await permits(8, () => user());
        const waiting = expect(user({ waitMs: MINUTE })).rejects.toMatchObject(UNAVAILABLE);
        await settle();
        await world.whileSavingFails("before", () => expect(world.capacity.release(held[0] as Permit)).rejects.toMatchObject(UNAVAILABLE));
        await waiting;
        expect(await world.capacity.release(held[0] as Permit)).toBe(true);
        expect(await inUse()).toEqual({ immediate: 7, background: 0 });
      });
    });

    describe("giving a permit back", () => {
      it("works once, and never for a slot that is somebody else's by now", async () => {
        await begin();
        const late = await granted(user());
        await world.advance(PERMIT_MS);
        const others = await permits(8, () => user());
        expect(await world.capacity.release(late)).toBe(false);
        expect(await world.capacity.release(others[0] as Permit)).toBe(true);
        await granted(user());
        expect(await world.capacity.release(others[0] as Permit)).toBe(false);
        expect(await inUse()).toEqual({ immediate: 8, background: 0 });
      });
    });

    describe("a provider's wait", () => {
      it("stops new calls for its pool only, also after a restart, and also in a turn that runs", async () => {
        await begin();
        const turn = await granted(background("turn"));
        await world.capacity.release(await granted(user()), { retryAfterMs: 90 * SECOND });
        await world.restart();
        const refused = { granted: false, reason: "provider", retryAfterMs: 90 * SECOND };
        expect(await user({ waitMs: 10 * SECOND })).toEqual(refused);
        expect(await background("job")).toEqual(refused);
        expect(await world.capacity.renew(turn, 1)).toEqual(refused);
        await granted(user({ model: OTHER_MODEL }));
        await granted(background("elsewhere", { model: OTHER_MODEL }));
        await world.advance(90 * SECOND);
        expect(world.woken).toEqual(["job pt-PT"]);
        await granted(user());
      });

      it("counts when it comes with a late release, never gets shorter, and takes back a slot nobody came for", async () => {
        await begin({ slots: 3 });
        const late = await granted(background("late"));
        await background("next");
        await world.advance(PERMIT_MS);
        expect(world.woken).toEqual(["next pt-PT"]);
        expect(await world.capacity.release(late, { retryAfterMs: MINUTE })).toBe(false);
        await world.capacity.release(late, { retryAfterMs: SECOND });
        expect(await background("next")).toEqual({ granted: false, reason: "provider", retryAfterMs: MINUTE });
      });

      it("ends after a day at most, whatever was asked", async () => {
        await begin();
        await world.capacity.release(await granted(user()), { retryAfterMs: Infinity });
        expect(await user()).toEqual({ granted: false, reason: "provider", retryAfterMs: 24 * 60 * MINUTE });
      });
    });

    describe("a user who waits", () => {
      it("gets the slot that frees up", async () => {
        await begin();
        const [first] = await permits(8, () => user());
        const waiting = user({ waitMs: 10 * SECOND });
        await world.advance(9 * SECOND);
        await world.capacity.release(first as Permit);
        await granted(waiting);
      });

      it("waits up to the limit and no longer", async () => {
        await begin();
        await permits(8, () => user());
        let answer: CapacityAnswer | undefined;
        const waiting = user({ waitMs: 10 * SECOND }).then((result) => (answer = result));
        await settle();
        await world.advance(10 * SECOND - 1);
        await settle();
        expect(answer).toBeUndefined();
        await world.advance(1);
        expect(await waiting).toEqual({ granted: false, reason: "busy" });
      });

      it("isn't served late when the coordinator was too busy to answer in time", async () => {
        await begin();
        await permits(8, () => user());
        await world.advance(PERMIT_MS - 5 * SECOND);
        const late = user({ waitMs: 10 * SECOND });
        await settle();
        // The clock goes on, but no timer runs until the next question.
        vi.setSystemTime(Date.now() + 10 * SECOND + 1);
        expect(await inUse()).toEqual({ immediate: 0, background: 0 });
        expect(await late).toMatchObject({ granted: false });
      });

      it("is refused at once when nothing can free up in time, and told when to try again", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 4 } } });
        for (let call = 0; call < 4; call += 1) await world.capacity.release(await granted(user()));
        await world.advance(30 * SECOND);
        expect(await user({ waitMs: 30 * SECOND - 1 })).toEqual({ granted: false, reason: "rate", retryAfterMs: 30 * SECOND });
        const waiting = user({ waitMs: 30 * SECOND });
        await settle();
        await world.advance(30 * SECOND);
        await granted(waiting);
      });

      it("takes turns with the users of other projects", async () => {
        await begin();
        const held = await permits(8, () => user());
        const order: string[] = [];
        const queue = ["bookshop", "bookshop", "bookshop", "museum"].map((project) =>
          user({ project, waitMs: MINUTE }).then(() => order.push(project)),
        );
        await settle();
        for (const permit of held.slice(0, 4)) await world.capacity.release(permit);
        await Promise.all(queue);
        expect(order.indexOf("museum")).toBeLessThan(2);
      });
    });

    describe("a pause", () => {
      it("stops new background turns and nothing else, says since when, and lasts through a restart", async () => {
        await begin({ slots: 4 });
        const [turn] = await permits(2, (index) => background(`job${index}`));
        const pausedSince = (await granted(world.capacity.renew(turn as Permit, 1))).expiresAt - PERMIT_MS;
        await world.capacity.pause();
        await world.restart({ slots: 4 });
        await world.advance(SECOND);
        await world.capacity.pause();
        expect(await world.capacity.status()).toMatchObject({ pausedSince, backgroundRunning: true });
        await permits(2, () => user());
        // A turn that has its permit finishes.
        await granted(world.capacity.renew(turn as Permit, 1));
        await world.capacity.release(turn as Permit);
        expect(await background("new")).toEqual({ granted: false, reason: "paused" });
        await granted(user());
        await world.advance(PERMIT_MS);
        expect(await world.capacity.status()).toMatchObject({ pausedSince, backgroundRunning: false, waiting: { background: 1 } });
        expect(world.woken).toEqual([]);
        await world.capacity.resume();
        expect(world.woken).toEqual(["new pt-PT"]);
        await granted(background("new"));
        expect((await world.capacity.status()).pausedSince).toBeUndefined();
      });

      it("tells a turn that runs what its next call waits for", async () => {
        await begin();
        const turn = await granted(background("job"));
        await world.capacity.pause();
        const answer = await world.capacity.renew(turn, 1, { retryAfterMs: MINUTE });
        expect(answer).toEqual({ granted: false, reason: "provider", retryAfterMs: MINUTE });
      });

      it("takes back a slot that was offered and not taken yet", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        await background("next");
        await world.capacity.release(running);
        expect(world.woken).toEqual(["next pt-PT"]);
        await world.capacity.pause();
        expect(await background("next")).toEqual({ granted: false, reason: "paused" });
        expect(await world.capacity.status()).toMatchObject({ backgroundRunning: false, waiting: { background: 1 } });
        // Users needn't leave a slot to work that can't start.
        await permits(3, () => user());
      });
    });

    describe("waking", () => {
      it("happens when a permit ends unreturned, also after a restart", async () => {
        await begin({ slots: 3 });
        await granted(background("lost"));
        await background("next");
        await world.restart({ slots: 3 });
        await world.advance(PERMIT_MS - 1);
        expect(world.woken).toEqual([]);
        await world.advance(1);
        expect(world.woken).toEqual(["next pt-PT"]);
        await granted(background("next"));
      });

      it("offers the slot again when a wake-up gets lost, to others first, and in the end to nobody", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        for (const who of ["gone", "next"]) await background(who);
        await world.capacity.release(running);
        await world.advance(10 * SECOND);
        expect(world.woken).toEqual(["gone pt-PT", "next pt-PT"]);
        await world.capacity.release(await granted(background("next")));
        await world.advance(5 * MINUTE);
        expect(world.woken).toEqual(["gone pt-PT", "next pt-PT", "gone pt-PT", "gone pt-PT"]);
        expect((await world.capacity.status()).waiting.background).toBe(0);
        // Asking again is always enough.
        await granted(background("gone"));
      });

      it("happens when a user who held it up is turned away", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        await world.capacity.release(await granted(user({ tokens: 100 })));
        const turns = await permits(6, (index) => background(`job${index}`, { tokens: index ? 1 : 45 }));
        await background("next", { tokens: 100 });
        const large = user({ tokens: 850, waitMs: 10 * SECOND });
        const small = user({ tokens: 10, waitMs: 5 * MINUTE });
        await settle();
        for (const turn of turns) await world.capacity.release(turn);
        expect((await world.capacity.status()).waiting).toEqual({ immediate: 2, background: 1 });
        expect(world.woken).toEqual([]);
        await world.advance(10 * SECOND);
        expect(await large).toMatchObject({ granted: false });
        await granted(small);
        expect(world.woken).toEqual(["next pt-PT"]);
      });

      it("happens within a minute when only a user held it up, who is gone after a crash", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        await world.capacity.release(await granted(background("job", { tokens: 200 })));
        void user({ tokens: 900, waitMs: 5 * MINUTE }).catch(() => undefined);
        await settle();
        expect(await background("next", { tokens: 200 })).toMatchObject({ granted: false });
        await world.restart();
        await world.advance(MINUTE);
        expect(world.woken).toContain("next pt-PT");
      });

      it("goes on by itself after a save that failed", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        await background("next");
        await world.whileSavingFails("after", () => expect(world.capacity.release(running)).rejects.toMatchObject(UNAVAILABLE));
        await world.advance(30 * SECOND);
        expect(world.woken).toContain("next pt-PT");
      });

      it.each(["pause", "leave"] as const)("doesn't happen when a %s takes the slot back at the same moment", async (what) => {
        await begin({ slots: 3 });
        await granted(background("running"));
        await background("next");
        // The permit has ended, but no timer has run yet.
        vi.setSystemTime(Date.now() + PERMIT_MS);
        await (what === "pause" ? world.capacity.pause() : world.capacity.leave({ jobId: "next", locale: "pt-PT" }));
        expect(world.woken).toEqual([]);
      });

      it("skips a locale that left", async () => {
        await begin({ slots: 3 });
        const running = await granted(background("running"));
        for (const who of ["cancelled", "next"]) await background(who);
        await world.capacity.leave({ jobId: "cancelled", locale: "pt-PT" });
        await world.capacity.release(running);
        expect(world.woken).toEqual(["next pt-PT"]);
        // Also with a slot already kept for it.
        await world.capacity.leave({ jobId: "next", locale: "pt-PT" });
        await granted(background("another"));
      });
    });

    describe("a full line", () => {
      const limits = { slots: 3, placesInLine: 3 };

      it("tells the next locale so, and holds up nobody else", async () => {
        await begin(limits);
        const running = await granted(background("running"));
        for (const who of ["a", "b", "c"]) expect(await background(who)).toEqual({ granted: false, reason: "busy" });
        expect(await background("late")).toEqual({ granted: false, reason: "full" });
        expect(await background("a")).toEqual({ granted: false, reason: "busy" });
        expect(await background("elsewhere", { model: OTHER_MODEL })).toEqual({ granted: false, reason: "busy" });
        expect((await world.capacity.status()).waiting).toEqual({ immediate: 0, background: 4 });
        await granted(user());
        await world.capacity.release(running);
        expect(world.woken).toEqual(["a pt-PT"]);
        expect(await background("late")).toEqual({ granted: false, reason: "busy" });
      });

      it("keeps out a locale from another pool's line too, and takes it out of that one", async () => {
        await begin(limits);
        const running = await granted(background("running"));
        for (const who of ["a", "b", "c"]) await background(who);
        await background("mover", { model: OTHER_MODEL });
        expect(await background("mover")).toEqual({ granted: false, reason: "full" });
        expect((await world.capacity.status()).waiting.background).toBe(3);
        for (const who of ["a", "b", "c"]) await world.capacity.leave({ jobId: who, locale: "pt-PT" });
        await world.capacity.release(running);
        expect(world.woken).toEqual([]);
      });

      it("keeps everybody who is in it when the limit gets lower", async () => {
        await begin(limits);
        await granted(background("running"));
        for (const who of ["a", "b", "c"]) await background(who);
        await world.restart({ ...limits, placesInLine: 1 });
        for (const who of ["a", "b", "c"]) expect(await background(who)).toEqual({ granted: false, reason: "busy" });
        expect(await background("late")).toEqual({ granted: false, reason: "full" });
      });
    });

    describe("lower limits", () => {
      it("leave running calls alone, and hold for the next ones", async () => {
        await begin();
        const turns = await permits(6, (index) => background(`job${index}`));
        const small = { slots: 4, userSlots: 1 };
        await world.restart(small);
        expect(await inUse()).toEqual({ immediate: 0, background: 6 });
        expect(await world.capacity.renew(turns[0] as Permit, 1)).toEqual({ granted: false, reason: "busy" });
        expect(await user()).toMatchObject({ granted: false, reason: "busy" });
        for (const turn of turns.slice(0, 3)) expect(await world.capacity.release(turn)).toBe(true);
        await granted(world.capacity.renew(turns[4] as Permit, 1));
        expect(await background("new")).toMatchObject({ granted: false, reason: "busy" });
        await world.capacity.release(turns[3] as Permit);
        expect(world.woken).toEqual(["new pt-PT"]);
      });

      it("hold for slots that were offered and not taken yet", async () => {
        await begin();
        const turns = await permits(6, (index) => background(`job${index}`));
        for (let index = 0; index < 6; index += 1) await background(`next${index}`);
        for (const turn of turns) await world.capacity.release(turn);
        expect(world.woken).toHaveLength(6);
        await world.restart({ slots: 4, userSlots: 1 });
        const answers = await Promise.all(Array.from({ length: 6 }, (_, index) => background(`next${index}`)));
        expect(answers.filter((answer) => answer.granted)).toHaveLength(3);
      });

      it("let nobody hold up the line with a call that has become too large", async () => {
        await begin({ pools: { [MODEL]: { tokensPerMinute: 1_000 } } });
        for (let call = 0; call < 5; call += 1) await world.capacity.release(await granted(background("small", { tokens: 100 })));
        expect(await background("large", { tokens: 700 })).toMatchObject({ granted: false, reason: "rate" });
        await world.restart({ pools: { [MODEL]: { tokensPerMinute: 800 } } });
        await granted(background("small", { tokens: 100 }));
        await granted(user({ tokens: 200 }));
        expect(await background("large", { tokens: 700 })).toEqual({ granted: false, reason: "too-large" });
      });
    });

    describe("models that share a limit", () => {
      const both = [MODEL, OTHER_MODEL];

      it("never pass it together, whoever calls", async () => {
        await begin({ pools: { shared: { models: both, requestsPerMinute: 8 }, [THIRD_MODEL]: {} } });
        const turn = await granted(background("job"));
        await granted(world.capacity.renew(turn, 1));
        // Its fallback.
        await world.capacity.release(turn);
        for (let index = 0; index < 4; index += 1)
          await world.capacity.release(await granted(background("job", { model: both[index % 2] as string })));
        for (const model of both) expect(await background("job", { model })).toMatchObject({ granted: false, reason: "rate" });
        for (const model of both) await granted(user({ model }));
        for (const model of both) expect(await user({ model })).toMatchObject({ granted: false, reason: "rate" });
        await granted(user({ model: THIRD_MODEL }));
      });

      it("share calls at once, tokens, the line and a provider's wait too", async () => {
        const shared = { models: both, callsAtOnce: 4, tokensPerMinute: 1_000 };
        await begin({ placesInLine: 2, pools: { shared, [THIRD_MODEL]: {} } });
        const turns = await permits(3, (index) => background(`job${index}`, { model: both[index % 2] as string }));
        for (const [index, model] of both.entries())
          expect(await background(`next${index}`, { model })).toEqual({ granted: false, reason: "busy" });
        expect(await background("last", { model: OTHER_MODEL })).toEqual({ granted: false, reason: "full" });
        for (const turn of turns) await world.capacity.release(turn);
        await world.capacity.release(await granted(user({ tokens: 500 })));
        expect(await user({ model: OTHER_MODEL, tokens: 500 })).toMatchObject({ granted: false, reason: "rate" });
        await world.capacity.release(await granted(user({ model: OTHER_MODEL })), { retryAfterMs: MINUTE });
        expect(await user()).toEqual({ granted: false, reason: "provider", retryAfterMs: MINUTE });
        await granted(user({ model: THIRD_MODEL }));
      });

      const apart = { [MODEL]: { requestsPerMinute: 4, callsAtOnce: 4 }, [OTHER_MODEL]: { requestsPerMinute: 4, callsAtOnce: 4 } };
      it("don't pass it when they are put together right after a full minute", async () => {
        await begin({ pools: apart });
        for (let index = 0; index < 8; index += 1) await world.capacity.release(await granted(user({ model: both[index % 2] as string })));
        await world.restart({ pools: { shared: { models: both, requestsPerMinute: 8 } } });
        for (const model of both) expect(await user({ model })).toEqual({ granted: false, reason: "rate", retryAfterMs: MINUTE });
        await world.advance(MINUTE);
        await permits(8, (index) => user({ model: both[index % 2] as string }));
      });

      it("don't pass it when they are put together while turns run, which go on as soon as it holds", async () => {
        await begin({ pools: { [MODEL]: { callsAtOnce: 4 }, [OTHER_MODEL]: { callsAtOnce: 4 } } });
        const turns = await permits(6, (index) => background(`job${index}`, { model: both[index % 2] as string }));
        await world.restart({ pools: { shared: { models: both, callsAtOnce: 4 } } });
        expect(await user()).toEqual({ granted: false, reason: "busy" });
        for (const turn of turns) expect(await world.capacity.renew(turn, 1)).toEqual({ granted: false, reason: "busy" });
        for (const turn of turns.slice(0, 3)) await world.capacity.release(turn);
        for (const turn of turns.slice(3)) await granted(world.capacity.renew(turn, 1));
        await granted(user());
        expect(await user()).toEqual({ granted: false, reason: "busy" });
      });

      it("take their calls and a provider's wait along when they are taken apart", async () => {
        await begin({ pools: { shared: { models: both, requestsPerMinute: 8 } } });
        for (let index = 0; index < 4; index += 1) await world.capacity.release(await granted(user()));
        await world.capacity.release(await granted(user({ model: OTHER_MODEL })), { retryAfterMs: MINUTE });
        await world.restart({ pools: apart });
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
        expect(await user({ model: OTHER_MODEL })).toMatchObject({ granted: false, reason: "provider" });
      });

      it.each([
        { what: "calls of the last minute", limit: { requestsPerMinute: 4 }, isOver: true, reason: "rate", endsAfter: MINUTE },
        { what: "running calls", limit: { callsAtOnce: 4 }, isOver: false, reason: "busy", endsAfter: PERMIT_MS },
      ])("count the $what of one that a deploy takes out of the limits", async ({ limit, isOver, reason, endsAfter }) => {
        await begin({ pools: { shared: { models: both, ...limit } } });
        for (const permit of await permits(3, () => user({ model: OTHER_MODEL }))) if (isOver) await world.capacity.release(permit);
        const without = { pools: { shared: { models: [MODEL], ...limit } } };
        await world.restart(without);
        await world.capacity.release(await granted(user()));
        if (!isOver) await granted(user());
        expect(await user()).toMatchObject({ granted: false, reason });
        await world.advance(endsAfter - 1);
        // Also after one more restart.
        await world.restart(without);
        expect(await user()).toMatchObject({ granted: false, reason });
        await world.advance(1);
        await permits(4, () => user());
      });

      const together = { shared: { models: both, requestsPerMinute: 4 } };
      it.each<[string, Record<string, unknown>, string]>([
        ["pools that aren't set", { pools: undefined }, "shared"],
        ["a typo that puts it in a second pool", { pools: { ...together, [THIRD_MODEL]: { models: [OTHER_MODEL] } } }, "shared"],
        ["no pools at all", { pools: {} }, "shared"],
        ["the pool under another name", { pools: { renamed: together.shared } }, "renamed"],
      ])("count the calls of one that is taken out after a deploy with %s", async (_, between, name) => {
        for (const isSavedBetween of [false, true]) {
          await begin({ pools: together });
          const calls = await permits(3, () => user({ model: OTHER_MODEL }));
          if (!isSavedBetween) for (const permit of calls) await world.capacity.release(permit);
          await world.restart(between as Partial<CapacityLimits>);
          await world.capacity.status();
          if (isSavedBetween) for (const permit of calls) await world.capacity.release(permit);
          await world.restart({ pools: { [name]: { models: [MODEL], requestsPerMinute: 4 } } });
          await granted(user());
          expect(await user(), `saved between: ${isSavedBetween}`).toMatchObject({ granted: false, reason: "rate" });
        }
      });

      const limitsOf4 = [
        { limit: { requestsPerMinute: 4 }, no: { reason: "rate", retryAfterMs: MINUTE }, endsAfter: MINUTE },
        { limit: { callsAtOnce: 4 }, no: { reason: "busy" }, endsAfter: PERMIT_MS },
      ];
      const pools = (groups: Record<string, string[]>, limit: PoolLimits) =>
        Object.fromEntries(Object.entries(groups).map(([name, models]) => [name, { models, ...limit }]));
      it.each<[string, Record<string, string[]>[]]>([
        ["another name", [{ next: both }]],
        ["another name without it", [{ next: [MODEL] }]],
        ["another name, then without it", [{ next: both }, { next: [MODEL] }]],
        ["without it, then another name", [{ shared: [MODEL] }, { next: [MODEL] }]],
        ["three names in a row, the last without it", [{ next: both }, { third: both }, { last: [MODEL] }]],
        ["the name of another pool, which gets its own", [{ other: [MODEL], shared: [THIRD_MODEL] }]],
        ["its models in a new pool and the other one", [{ next: [MODEL, THIRD_MODEL] }]],
        ["no pools in between", [{}, { next: [MODEL] }]],
      ])("count the last calls of one that is taken out of a pool that gets %s", async (_, deploys) => {
        for (const { limit, no, endsAfter } of limitsOf4) {
          await begin({ pools: pools({ shared: both, other: [THIRD_MODEL] }, limit) });
          // The one that stays was never called before.
          await permits(3, () => user({ model: OTHER_MODEL }));
          for (const groups of deploys) {
            await world.restart({ pools: pools(groups, limit) });
            await world.capacity.status();
          }
          await granted(user());
          expect(await user()).toEqual({ granted: false, ...no });
          // Nobody waits longer than until the calls are over.
          await world.advance(endsAfter);
          await permits(4, () => user());
        }
      });

      it("hold no other pool when one of them is in two by mistake, also after a restart", async () => {
        const fourth = "workers-ai/model-d/main-key";
        for (const { limit, no } of limitsOf4) {
          await begin({ slots: 20, pools: pools({ left: [MODEL, fourth], right: [OTHER_MODEL, THIRD_MODEL] }, limit) });
          await permits(2, () => user({ model: MODEL }));
          await permits(3, () => user({ model: OTHER_MODEL }));
          // The first is in both now, and the second in none.
          const mistake = { slots: 20, pools: pools({ left: [MODEL, fourth], right: [MODEL, THIRD_MODEL] }, limit) };
          for (let restarts = 0; restarts < 3; restarts += 1) {
            await world.restart(mistake);
            if (restarts === 0) await granted(user({ model: THIRD_MODEL }));
            expect(await user({ model: THIRD_MODEL })).toEqual({ granted: false, ...no });
          }
          await permits(2, () => user({ model: fourth }));
          expect(await user({ model: fourth })).toEqual({ granted: false, ...no });
        }
      });

      it("count the last calls of one that is taken out in both halves of its pool, until they are over", async () => {
        for (const { limit, no, endsAfter } of limitsOf4) {
          await begin({ slots: 20, pools: pools({ shared: [...both, THIRD_MODEL] }, limit) });
          await permits(4, () => user({ model: OTHER_MODEL }));
          await world.restart({ slots: 20, pools: pools({ left: [MODEL], right: [THIRD_MODEL] }, limit) });
          for (const model of [MODEL, THIRD_MODEL]) expect(await user({ model })).toEqual({ granted: false, ...no });
          // A refusal takes nothing, and nobody waits longer than they want to.
          const waiting = user({ waitMs: 10 * SECOND });
          await world.advance(10 * SECOND);
          expect(await waiting).toMatchObject({ granted: false, reason: no.reason });
          expect((await world.capacity.status()).inUse).toEqual({ immediate: 4, background: 0 });
          await world.advance(endsAfter - 10 * SECOND - 1);
          expect(await user()).toMatchObject({ granted: false });
          await world.advance(1);
          for (const model of [MODEL, THIRD_MODEL]) await permits(4, () => user({ model }));
        }
      });

      it("wait for the provider of one that was taken out, in whatever pool they are now", async () => {
        await begin({ pools: { shared: { models: both }, [THIRD_MODEL]: {} } });
        const late = await granted(user({ model: OTHER_MODEL }));
        await world.restart({ pools: { next: { models: [MODEL] }, [THIRD_MODEL]: {} } });
        await world.capacity.release(late, { retryAfterMs: MINUTE });
        expect(await user()).toEqual({ granted: false, reason: "provider", retryAfterMs: MINUTE });
        await granted(user({ model: THIRD_MODEL }));
      });

      it("give back an offered slot when the provider of one that was taken out asks to wait", async () => {
        await begin({ slots: 3, pools: { shared: { models: both } } });
        const late = await granted(background("running", { model: OTHER_MODEL }));
        await background("next");
        await world.restart({ slots: 3, pools: { next: { models: [MODEL] } } });
        await world.capacity.release(late);
        expect(world.woken).toEqual(["next pt-PT"]);
        await world.capacity.release(late, { retryAfterMs: MINUTE });
        expect(await background("next")).toEqual({ granted: false, reason: "provider", retryAfterMs: MINUTE });
      });

      it("count the running calls of one that was taken out before the next call of a turn, under a lower limit", async () => {
        await begin({ pools: { shared: { models: both, callsAtOnce: 6 } } });
        const turn = await granted(background("turn"));
        const running = await permits(3, () => user({ model: OTHER_MODEL }));
        await world.restart({ pools: { next: { models: [MODEL], callsAtOnce: 3 } } });
        expect(await world.capacity.renew(turn, 1)).toEqual({ granted: false, reason: "busy" });
        await world.capacity.release(running[0] as Permit);
        await granted(world.capacity.renew(turn, 1));
      });

      it("wait together for the provider when one that was taken out says so after its permit is over", async () => {
        const alone = { pools: { shared: { models: [MODEL] } } };
        for (const isTakenOutBefore of [true, false]) {
          await begin({ pools: { shared: { models: both } } });
          const late = await granted(user({ model: OTHER_MODEL }));
          if (isTakenOutBefore) await world.restart(alone);
          await world.advance(PERMIT_MS);
          // Saves, when nothing of it counts any more.
          await world.capacity.release(await granted(user()));
          await world.restart(alone);
          await world.capacity.release(late, { retryAfterMs: MINUTE });
          expect(await user(), `taken out before: ${isTakenOutBefore}`).toMatchObject({ granted: false, reason: "provider" });
        }
      });

      it("count together again when pools come back without one that was called meanwhile", async () => {
        await begin({ pools: together });
        await world.capacity.release(await granted(user({ model: OTHER_MODEL })));
        await world.restart({ pools: {} });
        await world.advance(MINUTE);
        // Saves, when nothing of it counts any more.
        await world.capacity.release(await granted(user()));
        await world.restart({ pools: {} });
        for (const permit of await permits(2, () => user({ model: OTHER_MODEL }))) await world.capacity.release(permit);
        await world.restart({ pools: { shared: { models: [MODEL], requestsPerMinute: 4 } } });
        await granted(user());
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
      });

      it("have nothing to do with each other while there are no pools", async () => {
        await begin({ pools: together });
        await world.capacity.release(await granted(user()));
        await world.capacity.release(await granted(user({ model: OTHER_MODEL })), { retryAfterMs: MINUTE });
        await world.restart({ pools: {} });
        expect(await user({ model: OTHER_MODEL })).toMatchObject({ granted: false, reason: "provider" });
        await permits(8, () => user());
      });

      it("never pass a limit in random events while they are grouped another way again and again", { timeout: 120_000 }, async () => {
        const seen = { immediate: 0, background: 0, renewed: 0, regrouped: 0, misconfigured: 0 };
        for (let seed = 1; seed <= seeds; seed += 1) await randomGroups(seed, seen);
        expect(Math.min(...Object.values(seen))).toBeGreaterThan(seeds / 2);
      });

      async function randomGroups(seed: number, seen: Record<string, number>): Promise<void> {
        const groupings = [
          {
            slots: 8,
            pools: {
              shared: { models: both, callsAtOnce: 4, requestsPerMinute: 10, tokensPerMinute: 1_000 },
              [THIRD_MODEL]: { callsAtOnce: 3, requestsPerMinute: 6 },
            },
          },
          {
            slots: 6,
            pools: {
              [MODEL]: { callsAtOnce: 3, requestsPerMinute: 8, tokensPerMinute: 600 },
              shared: { models: [OTHER_MODEL, THIRD_MODEL], callsAtOnce: 4, requestsPerMinute: 12, tokensPerMinute: 900 },
            },
          },
          { slots: 8, pools: { [MODEL]: {}, [OTHER_MODEL]: { requestsPerMinute: 4 } } },
        ];
        const random = randomFrom(seed);
        const pick = <T>(list: readonly T[]): T => list[random(list.length)] as T;
        const note = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1);
        let limits: Partial<CapacityLimits> & { slots: number } = pick(groupings);
        let held: Permit[] = [];
        const calls: { model: string; at: number; tokens: number }[] = [];

        /** Every yes is checked against the limits the coordinator has now, with all calls before it. */
        const begun = (what: string, answer: CapacityAnswer, tokens: number): void => {
          if (!answer.granted) return void (answer.reason === "misconfigured" && note("misconfigured"));
          note(what);
          const { permit } = answer;
          held = [...held.filter(({ id, expiresAt }) => id !== permit.id && expiresAt > Date.now()), permit];
          calls.push({ model: permit.model, at: Date.now(), tokens });
          const { poolOf, problemWith } = checkLimits(limits);
          expect(problemWith(permit.model), `seed ${seed}`).toBeUndefined();
          const pool = poolOf(permit.model) ?? permit.model;
          const { callsAtOnce = Infinity, requestsPerMinute = Infinity, tokensPerMinute = Infinity } = limits.pools?.[pool] ?? {};
          const lastMinute = calls.filter(({ model, at }) => poolOf(model) === pool && at > Date.now() - MINUTE);
          const most = (name: string, value: number, limit: number) =>
            expect(value, `seed ${seed}: ${name}, ${what}`).toBeLessThanOrEqual(limit);
          most("slots", held.length, limits.slots);
          most("calls at once", held.filter(({ model }) => poolOf(model) === pool).length, callsAtOnce);
          most("requests", lastMinute.length, requestsPerMinute);
          most(
            "tokens",
            lastMinute.reduce((sum, call) => sum + call.tokens, 0),
            tokensPerMinute,
          );
        };

        await begin(limits);
        for (let event = 0; event < 120; event += 1) {
          const dice = random(100);
          // An app of another version than the coordinator may ask for any of them.
          const call = { model: pick([...both, THIRD_MODEL]), tokens: random(200), project: `p${random(3)}` };
          const permit = held[random(held.length)];
          if (dice < 30) begun("immediate", await user(call), call.tokens);
          else if (dice < 55) begun("background", await background(`j${random(4)} l${random(3)}`, call), call.tokens);
          else if (dice < 70 && permit) begun("renewed", await world.capacity.renew(permit, call.tokens), call.tokens);
          else if (dice < 85 && permit) {
            await world.capacity.release(permit);
            held = held.filter((other) => other !== permit);
          } else if (dice < 90) {
            note("regrouped");
            limits = pick(groupings);
            await world.restart(limits);
          } else await world.advance(random(15 * SECOND));
        }
      }
    });

    describe("a mistake in the limits", () => {
      const fine = { requestsPerMinute: 8 };

      // What the types don't stop: a setting read from JSON, or from a variable that isn't set.
      it.each<[string, Record<string, unknown>, string]>([
        ["no pool", { [OTHER_MODEL]: fine }, "is in no pool"],
        ["a pool of its own name that names others", { [MODEL]: { models: [THIRD_MODEL] }, [OTHER_MODEL]: fine }, "is in no pool"],
        ["two pools", { shared: { models: [MODEL] }, [MODEL]: fine, [OTHER_MODEL]: fine }, "is in two pools: shared and"],
        ["a limit that doesn't exist", { [MODEL]: { requestPerMinute: 8 }, [OTHER_MODEL]: fine }, "requestPerMinute is not a limit"],
        [
          "a limit that isn't set",
          { [MODEL]: { requestsPerMinute: undefined }, [OTHER_MODEL]: fine },
          "requestsPerMinute must be a whole number",
        ],
        ["a limit too small to share", { [MODEL]: { callsAtOnce: 1 }, [OTHER_MODEL]: fine }, "callsAtOnce is 1, too little"],
      ])("stops the model with %s, and no other", async (_, pools, problem) => {
        await begin({ pools } as Partial<CapacityLimits>);
        const no = { granted: false, reason: "misconfigured" };
        expect(await user({ waitMs: MINUTE })).toEqual(no);
        expect(await background("job")).toEqual(no);
        await granted(user({ model: OTHER_MODEL }));
        const { limits, inUse, waiting } = await world.capacity.status();
        expect({ inUse, waiting }).toEqual({ inUse: { immediate: 1, background: 0 }, waiting: { immediate: 0, background: 0 } });
        expect(checkLimits(limits).problemWith(MODEL)).toContain(problem);
        expect(checkLimits(limits).problemWith(OTHER_MODEL)).toBeUndefined();
      });

      it.each<[string, Record<string, unknown>]>([
        ["one that is too small", { slots: 2 }],
        ["one that doesn't exist", { slot: 4 }],
        ["pools that aren't set", { pools: undefined }],
      ])("of the whole installation stops every model: %s", async (_, limits) => {
        await begin(limits as Partial<CapacityLimits>);
        for (const model of [MODEL, OTHER_MODEL]) expect(await user({ model })).toEqual({ granted: false, reason: "misconfigured" });
        expect(checkLimits((await world.capacity.status()).limits).problemWith(MODEL)).toBeTypeOf("string");
      });

      class Shared {
        models = [MODEL];
        requestsPerMinute = 8;
      }

      // A Durable Object can send only plain data, and the app reads there why its calls are refused.
      it.each<[string, unknown]>([
        ["correct pools without a prototype", { pools: Object.assign(Object.create(null), { [MODEL]: fine }) }],
        ["a correct pool without a prototype", { pools: { [MODEL]: Object.create(null) } }],
        [
          "limits of a class",
          new (class {
            slots = 8;
          })(),
        ],
        [
          "pools of a class",
          {
            pools: new (class {
              [MODEL] = fine;
            })(),
          },
        ],
        ["pools in a Map", { pools: new Map([[MODEL, fine]]) }],
        ["a pool of a class, which lists a model with an entry of its own", { pools: { [MODEL]: {}, shared: new Shared() } }],
        [
          "the same class without `new`",
          {
            pools: {
              [MODEL]: {},
              shared: class {
                static models = [MODEL];
              },
            },
          },
        ],
        ["models in a Set, also in another pool", { pools: { [MODEL]: { models: new Set([MODEL]) }, shared: { models: [MODEL] } } }],
        [
          "models in an object like a list",
          {
            pools: {
              [MODEL]: {
                models: new (class {
                  0 = MODEL;
                })(),
              },
            },
          },
        ],
        ["models that aren't set", { pools: { [MODEL]: { models: undefined } } }],
        ["a limit in a prototype", { pools: { [MODEL]: Object.create(fine) } }],
        ["a limit that is a symbol", { pools: { [MODEL]: { requestsPerMinute: Symbol("8") } } }],
        ["a limit that is a function", { pools: { [MODEL]: { requestsPerMinute: () => 8 } } }],
        ["a limit that isn't set", { pools: { [MODEL]: { requestsPerMinute: undefined } } }],
      ])("is the same in the status as in the limits that were given: %s", async (_, own) => {
        const limits = own as Partial<CapacityLimits>;
        await begin(limits);
        const problem = checkLimits(limits).problemWith(MODEL);
        expect(await user()).toMatchObject({ granted: problem === undefined });
        expect(checkLimits((await world.capacity.status()).limits).problemWith(MODEL)).toBe(problem);
      });

      it("stops a turn's next call and leaves nobody in line, also for a slot that was offered", async () => {
        await begin({ slots: 3 });
        const turn = await granted(background("running"));
        await background("offered");
        await world.capacity.release(turn);
        expect(world.woken).toEqual(["offered pt-PT"]);
        const other = await granted(user());
        await world.capacity.release(other);
        await background("waiting");
        await world.restart({ slots: 3, pools: { [OTHER_MODEL]: {} } });
        expect((await world.capacity.status()).waiting.background).toBe(0);
        const next = await granted(background("next", { model: OTHER_MODEL }));
        await world.restart({ slots: 3, pools: { [MODEL]: {} } });
        expect(await world.capacity.renew(next, 1)).toEqual({ granted: false, reason: "misconfigured" });
        expect(await world.capacity.release(next)).toBe(true);
        await granted(background("offered"));
      });

      it("ends with the deploy that mends it, and every call before it counts", async () => {
        await begin({ pools: { [MODEL]: { requestsPerMinute: 4 } } });
        for (let index = 0; index < 3; index += 1) await world.capacity.release(await granted(user()));
        expect(await user({ model: OTHER_MODEL })).toEqual({ granted: false, reason: "misconfigured" });
        await world.restart({ pools: { shared: { models: [MODEL, OTHER_MODEL], requestsPerMinute: 4 } } });
        await granted(user({ model: OTHER_MODEL }));
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
      });

      it("isn't a pool without limits, which only the slots hold", async () => {
        await begin({ pools: { [MODEL]: {}, [OTHER_MODEL]: { requestsPerMinute: 2 } } });
        for (let round = 0; round < 5; round += 1)
          for (const permit of await permits(8, () => user({ tokens: 1_000_000 }))) await world.capacity.release(permit);
        await permits(8, () => user());
        expect(await user()).toEqual({ granted: false, reason: "busy" });
      });
    });

    describe("the numbers for monitoring", () => {
      it("say what is in use, what was blocked, when the last permit was given out, and what waits", async () => {
        await begin({ slots: 4 });
        const early = await granted(background("early"));
        const startedAt = early.expiresAt - PERMIT_MS;
        expect(await world.capacity.status()).toEqual({
          limits: { slots: 4 },
          slots: 4,
          inUse: { immediate: 0, background: 1 },
          blocked: { immediate: 0, background: 0 },
          lastGrantAt: { background: startedAt },
          waiting: { immediate: 0, background: 0 },
          backgroundRunning: true,
        });
        await world.advance(MINUTE);
        await granted(world.capacity.renew(early, 1));
        await granted(background("lost"));
        await world.advance(MINUTE);
        await background("waits");
        const status = await world.capacity.status();
        expect(status.lastGrantAt).toEqual({ background: startedAt + MINUTE });
        expect(status.waiting).toEqual({ immediate: 0, background: 1 });
        expect(status.waitingSince).toBeGreaterThanOrEqual(startedAt + 2 * MINUTE);
        await world.capacity.release(early);
        await world.advance(PERMIT_MS);
        await world.restart({ slots: 4 });
        expect((await world.capacity.status()).blocked).toEqual({ immediate: 0, background: 1 });
      });
    });

    describe("saved state of another version", () => {
      const newer = (state: Record<string, unknown>) => ({
        version: 99,
        pausedAt: state.pausedAt,
        reservedUntil: state.reservedUntil,
        permits: "something else",
      });

      it("counts as all taken until its last permit is over, once, and a pause stays on", async () => {
        await begin();
        const turn = await granted(background("job"));
        await background("waits");
        await world.capacity.pause();
        await world.rewriteState(newer);
        expect(await user({ waitMs: 10 * SECOND })).toEqual({ granted: false, reason: "busy", retryAfterMs: PERMIT_MS });
        expect(await world.capacity.renew(turn, 1)).toEqual({ granted: false, reason: "ended" });
        await world.advance(PERMIT_MS - 1);
        await world.restart();
        expect(await user()).toEqual({ granted: false, reason: "busy", retryAfterMs: 1 });
        await world.advance(1);
        await granted(user());
        expect(await background("job")).toEqual({ granted: false, reason: "paused" });
      });

      it.each([
        ["has no version", () => ({})],
        ["is from the version that saved one pool for each model", () => ({ version: 2 })],
        ["isn't even an object", () => "nonsense"],
      ])("is as safe when it %s", async (_, change) => {
        await begin();
        await world.rewriteState(change);
        expect(await user()).toEqual({ granted: false, reason: "busy", retryAfterMs: PERMIT_MS });
        await world.advance(PERMIT_MS);
        await granted(user());
      });

      it("keeps a provider's wait, for its pool only", async () => {
        await begin();
        await world.capacity.release(await granted(user()), { retryAfterMs: 10 * MINUTE });
        await world.rewriteState((state) => ({ ...newer(state), providerWaits: state.providerWaits }));
        await settle();
        await world.advance(MINUTE);
        expect(await user()).toEqual({ granted: false, reason: "provider", retryAfterMs: 9 * MINUTE });
        await granted(user({ model: OTHER_MODEL }));
      });

      it("says until when nothing starts, instead of looking all free", async () => {
        await begin();
        const { expiresAt } = await granted(user());
        await world.rewriteState(newer);
        expect(await world.capacity.status()).toMatchObject({ closedUntil: expiresAt, backgroundRunning: true });
        await world.advance(PERMIT_MS);
        const status = await world.capacity.status();
        expect(status.closedUntil).toBeUndefined();
        expect(status.backgroundRunning).toBe(false);
      });

      it("starts nothing until its permits are over when it still counts by pool, and then passes no limit", async () => {
        await begin({ pools: { shared: { models: [MODEL, THIRD_MODEL], requestsPerMinute: 4 }, [OTHER_MODEL]: {} } });
        const now = Date.now();
        const end = now + PERMIT_MS;
        // As version 1 saved it.
        await world.rewriteState(() => ({
          version: 1,
          reservedUntil: end,
          providerWaits: [[OTHER_MODEL, now + 5 * MINUTE]],
          closedUntil: 0,
          lastTurn: now,
          permits: [{ id: "old", kind: "background", pool: MODEL, tokens: 1, calls: 1, expiresAt: end }],
          started: [[MODEL, [{ kind: "immediate", at: now, requests: 3, tokens: 3 }]]],
          turns: [[JSON.stringify(["pool", "immediate", MODEL]), now]],
          lastGrantAt: { immediate: now, background: now },
          blocked: { immediate: 0, background: 0 },
        }));
        expect(await user()).toEqual({ granted: false, reason: "busy", retryAfterMs: PERMIT_MS });
        expect(await world.capacity.renew({ id: "old", model: MODEL }, 1)).toEqual({ granted: false, reason: "ended" });
        await world.advance(PERMIT_MS - 1);
        expect(await user()).toEqual({ granted: false, reason: "busy", retryAfterMs: 1 });
        await world.advance(1);
        await permits(4, (index) => user({ model: [MODEL, THIRD_MODEL][index % 2] as string }));
        expect(await user()).toMatchObject({ granted: false, reason: "rate" });
        expect(await user({ model: OTHER_MODEL })).toEqual({ granted: false, reason: "provider", retryAfterMs: 5 * MINUTE - PERMIT_MS });
      });

      it("waits at least for the minute of calls it can't read", async () => {
        await begin();
        await world.capacity.release(await granted(user()));
        await world.rewriteState(newer);
        expect(await user()).toEqual({ granted: false, reason: "busy", retryAfterMs: MINUTE });
      });
    });

    describe("a nonsense request", () => {
      it("throws, and never looks like an outage", async () => {
        await begin();
        for (const tokens of [Number.NaN, -1, 1.5, Infinity]) {
          await expect(user({ tokens })).rejects.toThrow(RangeError);
          await expect(background("job", { tokens })).rejects.toThrow(RangeError);
        }
        await expect(user({ waitMs: Number.NaN })).rejects.toThrow(RangeError);
        expect(await inUse()).toEqual({ immediate: 0, background: 0 });
      });
    });

    it(
      "never goes over a limit in random events, with crashes, lost workers, late releases, waits and pauses",
      { timeout: 120_000 },
      async () => {
        const seen = { immediate: 0, background: 0, renewed: 0, failures: 0, restarts: 0, lost: 0, late: 0, waits: 0, pauses: 0, full: 0 };
        for (let seed = 1; seed <= seeds; seed += 1) await randomEvents(seed, seen);
        // The runs prove something only if all of this happens often.
        expect(Math.min(...Object.values(seen))).toBeGreaterThan(seeds / 2);
      },
    );

    async function randomEvents(seed: number, seen: Record<string, number>): Promise<void> {
      const pools = {
        [MODEL]: { callsAtOnce: 5, requestsPerMinute: 16 },
        [OTHER_MODEL]: { requestsPerMinute: 24, tokensPerMinute: 4_000 },
      };
      const random = randomFrom(seed);
      const pick = <T>(list: readonly T[]): T => list[random(list.length)] as T;
      const note = (what: string): void => void (seen[what] = (seen[what] ?? 0) + 1);
      /** Who holds a permit and may be calling, whatever the coordinator thinks. */
      let holders: { permit: Permit; kind: CallKind; isLost?: boolean }[] = [];
      /** Permits given back already. */
      const gone: Permit[] = [];
      /** Every call with a yes, as the providers see them. */
      const calls: { model: string; kind: CallKind; at: number; tokens: number }[] = [];
      const closedUntil: Record<string, number> = {};
      let now = 0;
      let isPaused = false;

      /** Undefined when saving failed. Then nobody knows whether it took effect, and the coordinator may crash with it. */
      const attempt = async <T>(operation: () => Promise<T>): Promise<T | undefined> => {
        if (random(12) > 0) return operation();
        note("failures");
        await world.whileSavingFails(pick(["before", "after"]), () => operation().catch(() => undefined));
        if (random(2) === 0) await world.restart({ pools });
        return undefined;
      };
      const begun = (answer: CapacityAnswer | undefined, kind: CallKind, tokens: number): Permit | undefined => {
        if (!answer?.granted) return undefined;
        const { permit } = answer;
        expect(now, `seed ${seed}: a call during a provider's wait`).toBeGreaterThanOrEqual(closedUntil[permit.model] ?? 0);
        calls.push({ model: permit.model, kind, at: now, tokens });
        return permit;
      };
      const check = (epoch: number): void => {
        holders = holders.filter(({ permit }) => permit.expiresAt > epoch + now);
        const most = (what: string, value: number, limit: number) => expect(value, `seed ${seed}: ${what}`).toBeLessThanOrEqual(limit);
        const held = (kind?: CallKind, model?: string) =>
          holders.filter((holder) => (kind ?? holder.kind) === holder.kind && (model ?? holder.permit.model) === holder.permit.model)
            .length;
        if (held() === 8) note("full");
        most("slots", held(), 8);
        most("background slots", held("background"), 6);
        most("calls at once", held(undefined, MODEL), 5);
        most("background calls at once", held("background", MODEL), 3);
        const started = (model: string, kind?: CallKind) =>
          calls.filter((call) => call.model === model && call.at > now - MINUTE && (kind ?? call.kind) === call.kind);
        const tokens = (kind?: CallKind) => started(OTHER_MODEL, kind).reduce((sum, call) => sum + call.tokens, 0);
        most("requests", started(MODEL).length, 16);
        most("background requests", started(MODEL, "background").length, 12);
        most("requests", started(OTHER_MODEL).length, 24);
        most("tokens", tokens(), 4_000);
        most("background tokens", tokens("background"), 3_000);
      };

      await begin({ pools });
      const first = await granted(user());
      const epoch = first.expiresAt - PERMIT_MS;
      calls.push({ model: MODEL, kind: "immediate", at: 0, tokens: 1 });
      holders.push({ permit: first, kind: "immediate" });
      for (let event = 0; event < 150; event += 1) {
        const dice = random(100);
        const call = { model: pick([MODEL, OTHER_MODEL]), tokens: random(600), project: `p${random(3)}` };
        const atWork = holders.filter(({ isLost }) => !isLost);
        const holder = atWork[random(atWork.length)];
        if (dice < 35) {
          const who = `j${random(5)} l${random(4)}`;
          const permit = begun(await attempt(() => background(who, call)), "background", call.tokens);
          if (permit) {
            note("background");
            expect(isPaused, `seed ${seed}: a turn during a pause`).toBe(false);
            holders.push({ permit, kind: "background" });
          }
        } else if (dice < 52) {
          const permit = begun(await attempt(() => user(call)), "immediate", call.tokens);
          if (permit) {
            note("immediate");
            holders.push({ permit, kind: "immediate" });
          }
        } else if (dice < 62 && holder?.kind === "background") {
          const permit = begun(await attempt(() => world.capacity.renew(holder.permit, call.tokens)), "background", call.tokens);
          if (permit) {
            note("renewed");
            holder.permit = permit;
          }
        } else if (dice < 72 && holder) {
          // Its call is over, so its slot is free whether or not anybody hears of it.
          holders = holders.filter((other) => other !== holder);
          gone.push(holder.permit);
          const retryAfterMs = random(10) === 0 ? 1 + random(40 * SECOND) : undefined;
          const isKnown = await attempt(() => world.capacity.release(holder.permit, { retryAfterMs }));
          if (isKnown !== undefined && retryAfterMs !== undefined) {
            note("waits");
            closedUntil[holder.permit.model] = Math.max(closedUntil[holder.permit.model] ?? 0, now + retryAfterMs);
          }
        } else if (dice < 76 && gone.length > 0) {
          note("late");
          await attempt(() => world.capacity.release(pick(gone)));
        } else if (dice < 78 && holder) {
          // Its worker is gone and gives nothing back, but its call may still run until the permit ends.
          note("lost");
          holder.isLost = true;
        } else if (dice < 81) {
          note("pauses");
          await attempt(() => (isPaused ? world.capacity.resume() : world.capacity.pause()));
          isPaused = (await world.capacity.status()).pausedSince !== undefined;
        } else if (dice < 85) {
          note("restarts");
          await world.restart({ pools });
        } else {
          const ms = random((random(5) === 0 ? 90 : 10) * SECOND);
          await world.advance(ms);
          now += ms;
        }
        check(epoch);
      }

      // Whatever failed on the way, nothing stays blocked for longer than one permit.
      await world.capacity.resume();
      await world.advance(PERMIT_MS);
      expect(await inUse(), `seed ${seed}`).toEqual({ immediate: 0, background: 0 });
      await permits(2, () => user());
    }
  });
}
