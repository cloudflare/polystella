import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Capacity, CapacityAnswer, Permit, PoolLimits } from "../src/capacity/capacity.js";
import type { CapacityCoordinator } from "../src/capacity/coordinator.js";
import { nodeCapacity, sqlite } from "../src/node/index.js";
import type { CapacityLimits, WaitingLocale } from "../src/server/index.js";
import { startOnNode } from "./capacity-world.js";
import { randomFrom } from "./fixtures.js";
import { defineCapacityFailureScenario } from "./scenarios/capacity-failures.js";

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

// tests/workerd/capacity-failures.test.ts runs the same scenario on the built package with its Durable Object.
defineCapacityFailureScenario(startOnNode, "on Node", Number(process.env.SEEDS ?? 100));

const CALL = { model: "model", project: "bookshop", tokens: 1, waitMs: 0 };
const TURN = { model: "model", project: "bookshop", tokens: 1, jobId: "job", locale: "pt-PT" };
const UNAVAILABLE = { name: "CapacityUnavailableError", retriable: true };
const quiet = { wake: () => undefined };
const permitsOf = (answers: PromiseSettledResult<CapacityAnswer>[]): Permit[] =>
  answers.flatMap((answer) => (answer.status === "fulfilled" && answer.value.granted ? [answer.value.permit] : []));

describe("two processes on one database file", () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "capacity-"));
    file = join(folder, "constellation.db");
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  const two = (limits: Partial<CapacityLimits> = {}): [Capacity, Capacity] => [
    nodeCapacity(sqlite(file), { ...quiet, limits }),
    nodeCapacity(sqlite(file), { ...quiet, limits }),
  ];
  it("never give out more than the limits when both are asked at the same moment, again and again", async () => {
    const limits = { pools: { model: { requestsPerMinute: 20 } } };
    const processes = two(limits);
    const fresh = () => nodeCapacity(sqlite(file), { ...quiet, limits }).status();
    let calls = 0;
    for (let round = 0; round < 15; round += 1) {
      const answers = await Promise.allSettled(
        processes.flatMap((capacity, side) => [
          ...Array.from({ length: 5 }, () => capacity.acquireImmediate(CALL)),
          ...Array.from({ length: 5 }, (_, index) => capacity.acquireBackground({ ...TURN, jobId: `job ${side} ${index}` })),
        ]),
      );
      const permits = permitsOf(answers);
      calls += permits.length;
      const { inUse } = await fresh();
      expect(inUse.immediate + inUse.background).toBeLessThanOrEqual(8);
      expect(inUse.background).toBeLessThanOrEqual(6);
      expect(inUse.immediate + inUse.background).toBeGreaterThanOrEqual(permits.length);
      for (const permit of permits) await processes[round % 2]?.release(permit).catch(() => processes[round % 2]?.release(permit));
    }
    expect(calls).toBeGreaterThan(10);
    expect(calls).toBeLessThanOrEqual(20);
  });

  // A save to a file each time, which takes long on a busy machine.
  it("never pass a limit in force when each of them groups the models another way", { timeout: 60_000 }, async () => {
    const room = { callsAtOnce: 4, requestsPerMinute: 8 };
    const sides: Record<string, PoolLimits>[] = [
      { a: room, b: room, c: room },
      { ab: { models: ["a", "b"], ...room }, c: room },
      { bc: { models: ["b", "c"], ...room }, a: room },
    ];
    const processes = sides.map((pools) => nodeCapacity(sqlite(file), { ...quiet, limits: { pools } }));
    const random = randomFrom(1);
    let held: { permit: Permit; side: number }[] = [];
    const calls: { model: string; at: number }[] = [];
    const waits = new Map<string, number>();
    const granted = [0, 0, 0];
    for (let round = 0; round < 400; round += 1) {
      const side = random(3);
      const capacity = processes[side] as CapacityCoordinator;
      // The first save of one that didn't save last fails, and then it reads what the others did.
      const twice = <T>(ask: () => Promise<T>) => ask().catch(ask);
      const answers = await Promise.allSettled(
        Array.from({ length: 1 + random(4) }, (_, index) => {
          const call = { ...CALL, model: ["a", "b", "c"][random(3)] as string };
          const turn = { ...call, jobId: `job ${side} ${index}`, locale: "pt-PT" };
          return twice(() => (random(2) ? capacity.acquireImmediate(call) : capacity.acquireBackground(turn)));
        }),
      );
      const now = Date.now();
      held = held.filter(({ permit }) => permit.expiresAt > now);
      const fresh = permitsOf(answers);
      held.push(...fresh.map((permit) => ({ permit, side })));
      calls.push(...fresh.map(({ model }) => ({ model, at: now })));
      granted[side] = (granted[side] ?? 0) + fresh.length;
      for (const { model } of fresh) {
        const [name, pool] = Object.entries(sides[side] ?? {}).find(([name, { models = [name] }]) => models.includes(model)) as [
          string,
          PoolLimits,
        ];
        const members = pool.models ?? [name];
        expect(held.length, `round ${round}: slots`).toBeLessThanOrEqual(8);
        expect(held.filter(({ permit }) => members.includes(permit.model)).length, `round ${round}: at once`).toBeLessThanOrEqual(4);
        const lastMinute = calls.filter((call) => members.includes(call.model) && call.at > now - 60_000);
        expect(lastMinute.length, `round ${round}: requests`).toBeLessThanOrEqual(8);
        for (const member of members) expect(waits.get(member) ?? 0, `round ${round}: a provider's wait`).toBeLessThanOrEqual(now);
      }
      // Its own permits, as each process gives back its own.
      const own = held.filter((other) => other.side === side);
      const over = own[random(own.length)];
      if (over && random(3) > 0) {
        const retryAfterMs = random(10) === 0 ? 1 + random(20_000) : undefined;
        await twice(() => capacity.release(over.permit, { retryAfterMs }));
        held = held.filter((other) => other !== over);
        if (retryAfterMs) waits.set(over.permit.model, Math.max(waits.get(over.permit.model) ?? 0, now + retryAfterMs));
      }
      await vi.advanceTimersByTimeAsync(random(8_000));
    }
    expect(Math.min(...granted)).toBeGreaterThan(30);
  });

  it("never renew a permit that the other one took back", async () => {
    const [old, next] = two();
    const answer = await old.acquireBackground(TURN);
    const permit = (answer as { permit: Permit }).permit;
    // It saves something first, so it has read what the old one did.
    await next.resume().catch(() => next.resume());
    expect(await next.release(permit)).toBe(true);
    const renewed = await old.renew(permit, 1).catch(() => old.renew(permit, 1));
    expect(renewed).toEqual({ granted: false, reason: "ended" });
    expect((await old.status()).inUse).toEqual({ immediate: 0, background: 0 });
  });

  it("start no background turn in one after the other paused", async () => {
    const [old, next] = two();
    await old.status();
    await next.pause();
    const answer = await old.acquireBackground(TURN).catch(() => old.acquireBackground(TURN));
    expect(answer).toEqual({ granted: false, reason: "paused" });
  });

  it("say that background work is running also when the other one started it", async () => {
    const [old, next] = two();
    await next.status();
    await old.acquireBackground(TURN);
    await next.pause().catch(() => next.pause());
    expect((await next.status()).backgroundRunning).toBe(true);
  });

  it("keep a provider's wait that only one of them heard of", async () => {
    const [old, next] = two();
    const first = (await old.acquireImmediate(CALL)) as { permit: Permit };
    await next.status();
    await old.release(first.permit, { retryAfterMs: 60_000 });
    const answer = await next.acquireImmediate(CALL).catch(() => next.acquireImmediate(CALL));
    expect(answer).toMatchObject({ granted: false, reason: "provider" });
  });
});

describe("a database that fails", () => {
  it("in any one save of a burst gives out only permits that are saved", async () => {
    for (let broken = 1; broken <= 12; broken += 1) {
      for (const when of ["before", "after"] as const) {
        const db = sqlite();
        let saves = 0;
        const capacity = nodeCapacity(
          {
            all: db.all,
            async batch(statements) {
              const isBroken = statements.length > 1 && (saves += 1) === broken;
              if (isBroken && when === "before") throw new Error("disk");
              const rows = await db.batch(statements);
              if (isBroken) throw new Error("disk");
              return rows;
            },
          },
          quiet,
        );
        const answers = await Promise.allSettled(
          Array.from({ length: 6 }, (_, index) => [
            capacity.acquireImmediate(CALL),
            capacity.acquireBackground({ ...TURN, jobId: `job ${index}` }),
          ]).flat(),
        );
        const after = nodeCapacity(db, quiet);
        for (const permit of permitsOf(answers)) expect(await after.release(permit), `save ${broken}, ${when}`).toBe(true);
        for (const answer of answers) if (answer.status === "rejected") expect(answer.reason).toMatchObject(UNAVAILABLE);
      }
    }
  });

  it("when it can't be read, starts no call whatever is asked, and works again afterwards", async () => {
    const db = sqlite();
    let isDown = true;
    const capacity = nodeCapacity(
      {
        all: (sql, params) => (isDown ? Promise.reject(new Error("disk")) : db.all(sql, params)),
        batch: (statements) => (isDown ? Promise.reject(new Error("disk")) : db.batch(statements)),
      },
      quiet,
    );
    const permit = { id: "permit", model: "model" };
    for (const question of [
      () => capacity.acquireImmediate({ ...CALL, waitMs: 60_000 }),
      () => capacity.acquireBackground(TURN),
      () => capacity.renew(permit, 1),
      () => capacity.release(permit),
      () => capacity.leave(TURN),
      () => capacity.pause(),
      () => capacity.resume(),
      () => capacity.status(),
    ])
      await expect(question()).rejects.toMatchObject(UNAVAILABLE);
    await vi.advanceTimersByTimeAsync(60_000);
    isDown = false;
    expect(await capacity.acquireImmediate(CALL)).toMatchObject({ granted: true });
    expect((await capacity.status()).inUse).toEqual({ immediate: 1, background: 0 });
  });

  it("when its saved state is cut off, starts no call", async () => {
    const db = sqlite();
    await nodeCapacity(db, quiet).acquireImmediate(CALL);
    await db.batch([{ sql: "UPDATE capacity SET value = substr(value, 1, 20) WHERE key = 'state'" }]);
    await expect(nodeCapacity(db, quiet).acquireImmediate(CALL)).rejects.toMatchObject(UNAVAILABLE);
  });
});

describe("a wake-up", () => {
  const limits = { slots: 3 };
  const lineOfTwo = async (wake: (locale: WaitingLocale) => void | Promise<void>): Promise<[CapacityCoordinator, Permit]> => {
    const capacity = nodeCapacity(sqlite(), { limits, wake });
    const running = (await capacity.acquireBackground({ ...TURN, jobId: "running" })) as { permit: Permit };
    await capacity.acquireBackground(TURN);
    return [capacity, running.permit];
  };

  it("can ask for the turn at once, from inside the call", async () => {
    let asked: Promise<CapacityAnswer> | undefined;
    const [capacity, running]: [CapacityCoordinator, Permit] = await lineOfTwo(async (locale) => {
      asked = capacity.acquireBackground({ ...TURN, ...locale });
      await asked;
    });
    await capacity.release(running);
    expect(await asked).toMatchObject({ granted: true });
  });

  it("that never returns holds up nothing", async () => {
    const [capacity, running] = await lineOfTwo(() => new Promise<void>(() => undefined));
    expect(await capacity.release(running)).toBe(true);
    expect(await capacity.acquireImmediate(CALL)).toMatchObject({ granted: true });
    expect(await capacity.acquireBackground(TURN)).toMatchObject({ granted: true });
  });
});
