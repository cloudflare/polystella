import { durableCapacity } from "@cloudflare/polystella-constellation/cloudflare/jobs";
import { abortAllDurableObjects, env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { vi } from "vitest";

import type { CapacityLimits, WaitingLocale } from "../../packages/constellation/src/server/index.js";
import type { CapacityWorld } from "../../packages/constellation/tests/scenarios/capacity.js";
import { TestCapacity } from "./fixture/worker.js";

const METHODS = ["put", "delete", "setAlarm"] as const;

export interface WorkerdWorld extends CapacityWorld {
  object(): ReturnType<typeof env.CAPACITY.getByName>;
  /** Makes some writes fail during `operation`, one by one, which the real storage never does. */
  whileWritesFail(
    which: (write: { method: (typeof METHODS)[number]; key: string }) => boolean,
    when: "before" | "after",
    operation: () => Promise<unknown>,
  ): Promise<void>;
}

let objects = 0;

/** The capacity scenarios on the built package with its Durable Object. Needs fake timers. */
export async function startInWorkerd(limits: Partial<CapacityLimits>): Promise<WorkerdWorld> {
  const name = `installation-${(objects += 1)}`;
  const object = () => env.CAPACITY.getByName(name);
  const woken: string[] = [];
  let isWakeFailing = false;
  const restart = async (own = limits): Promise<void> => {
    await abortAllDurableObjects();
    // The object's timers are gone with it. Clearing them also sets the clock back.
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
    TestCapacity.testLimits = own;
  };
  await restart();
  TestCapacity.wakeForTest = ({ jobId, locale }: WaitingLocale) => {
    woken.push(`${jobId} ${locale}`);
    if (isWakeFailing) throw new Error("no worker");
  };
  const whileWritesFail: WorkerdWorld["whileWritesFail"] = async (which, when, operation) => {
    await runInDurableObject(object(), (_, { storage }) => {
      for (const method of METHODS) {
        const write = storage[method].bind(storage) as (...entry: unknown[]) => Promise<unknown>;
        const mayFail = async (...entry: unknown[]): Promise<unknown> => {
          const isFailing = which({ method, key: String(entry[0]) });
          if (isFailing && when === "before") throw new Error("not saved");
          const result = await write(...entry);
          if (isFailing) throw new Error("saved, but nobody hears of it");
          return result;
        };
        Object.assign(storage, { [method]: mayFail });
      }
    });
    await operation();
    await runInDurableObject(object(), (_, { storage }) => {
      for (const method of METHODS) if (!Reflect.deleteProperty(storage, method)) throw new Error(`${method} still fails`);
    });
  };
  return {
    capacity: durableCapacity({ getByName: object }),
    woken,
    failWakes(isFailing) {
      isWakeFailing = isFailing;
    },
    async advance(ms) {
      const end = Date.now() + ms;
      const alarm = async () => (await runInDurableObject(object(), (_, { storage }) => storage.getAlarm())) ?? Infinity;
      for (;;) {
        const next = Math.min(await alarm(), end);
        // The object's own timers must run in its context.
        await runInDurableObject(object(), () => vi.advanceTimersByTimeAsync(Math.max(0, next - Date.now())));
        // Those timers may have set another alarm.
        if ((await alarm()) <= Date.now()) await runDurableObjectAlarm(object());
        else if (Date.now() >= end) return;
      }
    },
    restart,
    object,
    whileSavingFails: (when, operation) => whileWritesFail(({ method }) => method !== "setAlarm", when, operation),
    whileWritesFail,
    async rewriteState(change) {
      await runInDurableObject(object(), async (_, { storage }) => {
        await storage.put("state", change((await storage.get<Record<string, unknown>>("state")) ?? {}));
      });
      await restart();
    },
  };
}
