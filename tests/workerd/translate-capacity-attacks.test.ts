import { d1, r2 } from "@cloudflare/polystella-constellation/cloudflare";
import { createConstellation } from "@cloudflare/polystella-constellation/server";
import { env } from "cloudflare:test";

import type { StartCapacity } from "../../packages/constellation/tests/scenarios/capacity.js";
import { conforming } from "../../packages/constellation/tests/scenarios/conforming.js";
import { defineTranslateCapacityAttacks } from "../../packages/constellation/tests/scenarios/translate-capacity-attacks.js";
import { startInWorkerd } from "./capacity-world.js";

const { setTimeout: realTimeout } = globalThis;
let clock: { set: typeof setTimeout; clear: typeof clearTimeout } | undefined;
let replaced: typeof setTimeout | undefined;

/** The same as in translate-capacity.test.ts: the app's timers run out here, the object's inside the object. */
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

defineTranslateCapacityAttacks(
  {
    createConstellation: conforming(createConstellation),
    storage: () => ({ db: d1(env.DB), snapshots: r2(env.SNAPSHOTS) }),
    startCapacity: startBesideApp,
  },
  "in workerd",
  5,
);
