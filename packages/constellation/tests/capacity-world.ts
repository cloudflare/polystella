import { vi } from "vitest";

import type { CapacityCoordinator } from "../src/capacity/coordinator.js";
import { nodeCapacity, sqlite } from "../src/node/index.js";
import type { CapacityLimits, SqlDatabase } from "../src/server/index.js";
import type { CapacityWorld } from "./scenarios/capacity.js";

/** The capacity scenarios on the source with SQLite. Needs fake timers. */
export async function startOnNode(limits: Partial<CapacityLimits>): Promise<CapacityWorld> {
  const db = sqlite();
  const woken: string[] = [];
  let isWakeFailing = false;
  let failure: "before" | "after" | undefined;
  let running = {};
  const begin = (own: Partial<CapacityLimits>): CapacityCoordinator => {
    // The process before is gone, and its timers with it. Clearing them also sets the clock back.
    const process = (running = {});
    const now = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(now);
    const checked: SqlDatabase = {
      all: db.all,
      async batch(statements) {
        if (process !== running || (failure === "before" && statements.length > 1)) throw new Error("not saved");
        const rows = await db.batch(statements);
        if (failure === "after" && statements.length > 1) throw new Error("saved, but nobody hears of it");
        return rows;
      },
    };
    return nodeCapacity(checked, {
      limits: own,
      wake: ({ jobId, locale }) => {
        woken.push(`${jobId} ${locale}`);
        if (isWakeFailing) throw new Error("no worker");
      },
    });
  };
  const world = {
    capacity: begin(limits),
    woken,
    failWakes(isFailing: boolean) {
      isWakeFailing = isFailing;
    },
    async advance(ms: number) {
      await vi.advanceTimersByTimeAsync(ms);
    },
    async restart(own: Partial<CapacityLimits> = limits) {
      world.capacity = begin(own);
    },
    async whileSavingFails(when: "before" | "after", operation: () => Promise<unknown>) {
      failure = when;
      await operation();
      failure = undefined;
    },
    async rewriteState(change: (state: Record<string, unknown>) => unknown) {
      const [row] = await db.all("SELECT value FROM capacity WHERE key = 'state'");
      const state = change(JSON.parse(String(row?.value ?? "{}")) as Record<string, unknown>);
      await db.batch([
        {
          sql: "INSERT INTO capacity VALUES ('state', ?) ON CONFLICT DO UPDATE SET value = excluded.value",
          params: [JSON.stringify(state)],
        },
      ]);
      await world.restart();
    },
  };
  await world.capacity.status();
  return world;
}
