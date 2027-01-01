import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { capacityLimits } from "../src/capacity/capacity.js";
import { nodeCapacity, sqlite } from "../src/node/index.js";
import { startOnNode } from "./capacity-world.js";
import { defineCapacityScenario } from "./scenarios/capacity.js";

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

// tests/workerd/capacity.test.ts runs the same scenario on the built package with its Durable Object.
defineCapacityScenario(startOnNode, "on Node", Number(process.env.SEEDS ?? 100));

it("never gives out a slot twice when two processes use one database, as during a restart", async () => {
  const db = sqlite();
  const processes = [0, 1].map(() => nodeCapacity(db, { wake: () => undefined }));
  let granted = 0;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const call = { pool: "model", project: "bookshop", tokens: 1, waitMs: 0 };
    // The one that didn't save last is refused, and reads the newer state before its next answer.
    const answer = await processes[attempt % 3 === 0 ? 0 : 1]?.acquireImmediate(call).catch(() => undefined);
    if (answer?.granted) granted += 1;
  }
  expect(granted).toBe(8);
});

it("doesn't run all the time while the next change is further away than a timer can say", async () => {
  const permitMs = 40 * 86_400_000;
  const capacity = nodeCapacity(sqlite(), { limits: { permitMs }, wake: () => undefined });
  const call = { pool: "model", project: "bookshop", tokens: 1 };
  for (let index = 0; index < 8; index += 1) await capacity.acquireImmediate({ ...call, waitMs: 0 });
  await capacity.acquireBackground({ ...call, jobId: "job", locale: "pt-PT" });
  const waiting = capacity.acquireImmediate({ ...call, waitMs: 2 * permitMs });
  await capacity.status();
  const timers = vi.spyOn(globalThis, "setTimeout");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(timers).not.toHaveBeenCalled();
  timers.mockRestore();
  await vi.advanceTimersByTimeAsync(permitMs);
  expect(await waiting).toMatchObject({ granted: true });
});

it.each([
  ["shares that leave nothing for the other", { slots: 2 }, "slots is 2, too little for the shares of users (2) and background work (1)"],
  ["a pool too small for both", { pools: { model: { requestsPerMinute: 1 } } }, "model: requestsPerMinute is 1, too little"],
  ["no share for users", { userSlots: 0 }, "userSlots must be a whole number from 1 up"],
  ["no slots", { slots: 0 }, "slots must be a whole number from 1 up"],
  ["a limit that isn't a number", { pools: { model: { tokensPerMinute: Number.NaN } } }, "model: tokensPerMinute must be a whole number"],
])("refuses to start with %s", (_, limits, message) => {
  expect(() => capacityLimits(limits)).toThrow(message);
});
