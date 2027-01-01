import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { durableCapacity } from "@cloudflare/polystella-constellation/cloudflare/jobs";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import type { StartCapacity } from "../../packages/constellation/tests/scenarios/capacity.js";
import { conforming } from "../../packages/constellation/tests/scenarios/conforming.js";
import { defineTranslateCapacityScenario } from "../../packages/constellation/tests/scenarios/translate-capacity.js";
import { startInWorkerd } from "./capacity-world.js";

const { setTimeout: realTimeout } = globalThis;
/** The fake clock's own functions, below those that replace them here. */
let clock: { set: typeof setTimeout; clear: typeof clearTimeout } | undefined;
let replaced: typeof setTimeout | undefined;

/**
 * `startInWorkerd` for an app beside the object. The clock moves inside the object, and workerd lets nothing there touch what belongs
 * to the app. So the app's timers are only noted there, and run out here, each at its own time.
 */
const startBesideApp: StartCapacity = async (limits) => {
  if (globalThis.setTimeout !== replaced) clock = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const { set, clear } = clock as NonNullable<typeof clock>;
  Object.assign(globalThis, { setTimeout: set, clearTimeout: clear });
  const world = await startInWorkerd(limits);
  const timers = new Map<unknown, { at: number; run: () => void }>();
  replaced = ((callback: () => void, ms = 0) => {
    if (new Error("who asks").stack?.includes("/capacity/coordinator")) return set(callback, ms);
    const id = set(() => undefined, ms);
    timers.set(id, { at: Date.now() + Math.max(0, ms), run: callback });
    return id;
  }) as typeof setTimeout;
  const clearHere = (id: unknown): void => {
    timers.delete(id);
    clear(id as number);
  };
  Object.assign(globalThis, { setTimeout: replaced, clearTimeout: clearHere });
  return {
    ...world,
    async advance(ms) {
      const end = Date.now() + ms;
      for (;;) {
        const next = Math.min(end, ...[...timers.values()].map(({ at }) => at));
        await world.advance(Math.max(0, next - Date.now()));
        const due = [...timers].filter(([, { at }]) => at <= Date.now());
        if (due.length === 0 && Date.now() >= end) return;
        for (const [id, { run }] of due) if (timers.delete(id)) run();
        await new Promise((resume) => realTimeout(resume, 0));
        await world.capacity.status();
      }
    },
  };
};

// The built package without nodejs_compat, on D1, R2 and its Durable Object: the same scenario as
// packages/constellation/tests/translate-capacity.test.ts.
defineTranslateCapacityScenario(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }),
    startCapacity: startBesideApp,
    durableCapacity,
  },
  "in workerd",
);
