import { durableCapacity } from "@cloudflare/polystella-constellation/cloudflare/jobs";
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineCapacityScenario } from "../../packages/constellation/tests/scenarios/capacity.js";
import { startInWorkerd } from "./capacity-world.js";

const DAY_MS = 86_400_000;
const LOCALE = { jobId: "job", locale: "pt-PT" };

// Every step is a call to the object, and a busy CI machine takes ten times as long.
vi.setConfig({ testTimeout: 60_000 });

// Ahead of the real clock, so no alarm goes off by itself.
beforeEach(() => void vi.useFakeTimers({ now: Date.now() + DAY_MS }));
afterEach(() => void vi.useRealTimers());

// The built package without nodejs_compat, in its Durable Object: the same scenario as packages/constellation/tests/capacity.test.ts.
defineCapacityScenario(startInWorkerd, "in workerd", 10);

describe("the capacity object", () => {
  it("sets its alarm again when it went off early", async () => {
    const object = (await startInWorkerd({ slots: 3 })).object();
    const call = { model: "model", project: "bookshop", tokens: 1, jobId: "job" };
    const running = await object.acquireBackground({ ...call, locale: "pt-PT" });
    await object.acquireBackground({ ...call, locale: "fr-FR" });
    const alarm = () => runInDurableObject(object, (_, { storage }) => storage.getAlarm());
    const permitEnds = running.granted ? running.permit.expiresAt : undefined;
    expect(await alarm()).toBe(permitEnds);
    expect(await runDurableObjectAlarm(object)).toBe(true);
    expect(await alarm()).toBe(permitEnds);
  });

  // Each is a row that Cloudflare counts.
  it("writes as much for a call as the README says", async () => {
    const world = await startInWorkerd({ slots: 3 });
    const call = { model: "model", project: "bookshop", tokens: 1 };
    const writesOf = async (operation: () => Promise<unknown>): Promise<number> => {
      let writes = 0;
      const count = (): boolean => ((writes += 1), false);
      await world.whileWritesFail(count, "before", operation);
      return writes;
    };
    const acquire = async (waitMs = 0) => {
      const answer = await world.capacity.acquireImmediate({ ...call, waitMs });
      if (!answer.granted) throw new Error(answer.reason);
      return answer.permit;
    };
    expect(await writesOf(async () => world.capacity.release(await acquire())), "a slot at once").toBe(2);

    const [first, second] = [await acquire(), await acquire(), await acquire()];
    expect(await writesOf(() => world.capacity.acquireImmediate({ ...call, waitMs: 0 })), "no slot").toBe(0);
    expect(await writesOf(() => world.capacity.status()), "the check of the limits").toBe(0);

    let waiting: ReturnType<typeof acquire> | undefined;
    const joins = await writesOf(async () => {
      waiting = acquire(60_000);
      await world.capacity.status();
    });
    await world.capacity.release(first);
    const waited = await waiting!;
    expect(joins + (await writesOf(() => world.capacity.release(waited))), "a slot after a wait").toBe(1);

    expect(await writesOf(acquire), "the start of a call").toBe(1);
    await world.capacity.acquireBackground({ ...call, jobId: "job", locale: "pt-PT" });
    expect(1 + (await writesOf(() => world.capacity.release(second))), "a slot that goes on to a job").toBe(4);
  });

  it.each([
    // The state alone never fails in the real storage, which would keep the deleted place in line too. So here it has to ask again.
    ["its state", "put", "state", []],
    ["a place in line", "delete", "waiting:", ["next pt-PT"]],
    ["its alarm", "setAlarm", "", ["next pt-PT"]],
  ])("never exceeds a limit when only %s isn't saved", async (_, method, key, woken) => {
    const world = await startInWorkerd({ slots: 3 });
    const call = { model: "model", project: "bookshop", tokens: 1 };
    const next = { ...call, jobId: "next", locale: "pt-PT" };
    const running = await world.capacity.acquireBackground({ ...call, jobId: "running", locale: "pt-PT" });
    if (!running.granted) throw new Error("no permit");
    await world.capacity.acquireBackground(next);
    await world.whileWritesFail(
      (write) => write.method === method && write.key.startsWith(key),
      "before",
      () => expect(world.capacity.release(running.permit)).rejects.toMatchObject({ name: "CapacityUnavailableError" }),
    );
    await world.restart();
    await world.advance(165_000);
    expect(world.woken).toEqual(expect.arrayContaining(woken));
    expect(await world.capacity.acquireBackground(next)).toMatchObject({ granted: true });
    const users = await Promise.all([1, 2, 3].map(() => world.capacity.acquireImmediate({ ...call, waitMs: 0 })));
    expect(users.filter(({ granted }) => granted)).toHaveLength(2);
  });
});

describe("a long line", () => {
  it("is saved, and goes on after a pause", async () => {
    const world = await startInWorkerd({});
    await world.capacity.pause();
    for (let index = 0; index < 300; index += 1) {
      const jobId = `${index} ${"x".repeat(1_000)}`;
      await world.capacity.acquireBackground({ model: "model", project: "bookshop", tokens: 1, jobId, locale: "pt-PT" });
    }
    const saved = await runInDurableObject(world.object(), (_, { storage }) => storage.get("state"));
    expect(JSON.stringify(saved).length).toBeGreaterThan(256 * 1_024);
    await world.restart();
    await world.capacity.resume();
    expect(world.woken).toHaveLength(6);
  });
});

describe("the way to the capacity object", () => {
  it("leads to one object for the whole installation", async () => {
    const [one, other] = [durableCapacity(env.CAPACITY), durableCapacity(env.CAPACITY)];
    await one.pause();
    expect((await other.status()).pausedSince).toBe(Date.now());
  });

  it.each(["immediate", "background"] as const)("gives a slot back that is granted after nobody waits for it: %s", async (kind) => {
    const { capacity } = await startInWorkerd({});
    const { promise: isLate, resolve: arrive } = Promise.withResolvers<void>();
    const slow = durableCapacity({
      getByName: () => ({
        ...capacity,
        acquireImmediate: (call) => capacity.acquireImmediate(call).then((answer) => isLate.then(() => answer)),
        acquireBackground: (call) => capacity.acquireBackground(call).then((answer) => isLate.then(() => answer)),
      }),
    });
    const inUse = async () => (await capacity.status()).inUse[kind];
    const call = { model: "model", project: "bookshop", tokens: 1 };
    const asked = kind === "immediate" ? slow.acquireImmediate({ ...call, waitMs: 5_000 }) : slow.acquireBackground({ ...call, ...LOCALE });
    const refused = expect(asked).rejects.toMatchObject({ name: "CapacityUnavailableError" });
    expect(await inUse()).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    await refused;
    arrive();
    await vi.waitFor(async () => expect(await inUse()).toBe(0));
  });

  it("takes no permit from an object of before calls named a model, which checked no pool's limits, and gives it back", async () => {
    const released: string[] = [];
    const { capacity } = await startInWorkerd({});
    const answer = async () => ({ granted: true, permit: { id: "old", pool: undefined, expiresAt: Date.now() + 165_000 } }) as never;
    const release = async ({ id }: { id: string }) => released.push(id) > 0;
    const old = durableCapacity({ getByName: () => ({ ...capacity, acquireImmediate: answer, acquireBackground: answer, release }) });
    const call = { model: "model", project: "bookshop", tokens: 1 };
    const unavailable = { name: "CapacityUnavailableError", retriable: true };
    await expect(old.acquireImmediate({ ...call, waitMs: 0 })).rejects.toMatchObject(unavailable);
    await expect(old.acquireBackground({ ...call, ...LOCALE })).rejects.toMatchObject(unavailable);
    expect(released).toEqual(["old", "old"]);
  });

  it("ends in a clear, retriable error when nobody answers", async () => {
    const call = { model: "model", project: "bookshop", tokens: 1 };
    const unavailable = { name: "CapacityUnavailableError", retriable: true };
    const broken = durableCapacity({
      getByName() {
        throw new Error("overloaded");
      },
    });
    await expect(broken.acquireBackground({ ...call, jobId: "job", locale: "pt-PT" })).rejects.toMatchObject(unavailable);
    await expect(broken.release({ id: "permit", model: "model" })).rejects.toMatchObject(unavailable);

    const silent = durableCapacity({ getByName: () => ({ ...broken, acquireImmediate: () => new Promise(() => undefined) }) });
    const waiting = expect(silent.acquireImmediate({ ...call, waitMs: 5_000 })).rejects.toMatchObject(unavailable);
    await vi.advanceTimersByTimeAsync(15_000);
    await waiting;
  });
});
