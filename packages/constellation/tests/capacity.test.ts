import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { checkLimits } from "../src/capacity/capacity.js";
import { nodeCapacity, sqlite } from "../src/node/index.js";
import { startOnNode } from "./capacity-world.js";
import { defineCapacityDeploys } from "./scenarios/capacity-deploys.js";
import { defineCapacityScenario } from "./scenarios/capacity.js";

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

// tests/workerd/capacity.test.ts runs the same scenario on the built package with its Durable Object.
defineCapacityScenario(startOnNode, "on Node", Number(process.env.SEEDS ?? 100));
defineCapacityDeploys(startOnNode, "on Node", Number(process.env.SEEDS ?? 100));

it("never gives out a slot twice when two processes use one database, as during a restart", async () => {
  const db = sqlite();
  const processes = [0, 1].map(() => nodeCapacity(db, { wake: () => undefined }));
  let granted = 0;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const call = { model: "model", project: "bookshop", tokens: 1, waitMs: 0 };
    // The one that didn't save last is refused, and reads the newer state before its next answer.
    const answer = await processes[attempt % 3 === 0 ? 0 : 1]?.acquireImmediate(call).catch(() => undefined);
    if (answer?.granted) granted += 1;
  }
  expect(granted).toBe(8);
});

it("holds each process's own limits over the calls of both, when a deploy changes how models are grouped", async () => {
  const db = sqlite();
  const pools = [{ a: { requestsPerMinute: 4 }, b: { requestsPerMinute: 4 } }, { shared: { models: ["a", "b"], requestsPerMinute: 4 } }];
  const [old, next] = pools.map((own) => nodeCapacity(db, { limits: { pools: own }, wake: () => undefined }));
  const ask = async (process: typeof old, model: string) => {
    const call = { model, project: "bookshop", tokens: 1, waitMs: 0 };
    // Each has to read again what the other one saved.
    return process?.acquireImmediate(call).catch(() => process.acquireImmediate(call));
  };
  for (const process of [old, next, old]) expect(await ask(process, "a")).toMatchObject({ granted: true });
  expect(await ask(next, "b")).toMatchObject({ granted: true });
  expect(await ask(next, "b")).toMatchObject({ granted: false, reason: "rate" });
  expect(await ask(old, "a")).toMatchObject({ granted: true });
  expect(await ask(old, "a")).toMatchObject({ granted: false, reason: "rate" });
});

it("doesn't run all the time while the next change is further away than a timer can say", async () => {
  const permitMs = 40 * 86_400_000;
  const capacity = nodeCapacity(sqlite(), { limits: { permitMs }, wake: () => undefined });
  const call = { model: "model", project: "bookshop", tokens: 1 };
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
  ["limits that aren't an object", null as never, "limits must be a plain object"],
  ["a pool that isn't an object", { pools: { model: null as never } }, "pool model: must be a plain object"],
  // Neither has entries, so without the check both would look like no pools, which only the slots hold.
  ["pools in a Map", { pools: new Map([["model", { requestsPerMinute: 4 }]]) as never }, "pools must be a plain object"],
  [
    "a pool as the prototype",
    { pools: { __proto__: { models: ["model"], requestsPerMinute: 4 } } as never },
    "pools must be a plain object",
  ],
  [
    "pools in a prototype that has none itself",
    { pools: Object.create(Object.assign(Object.create(null), { model: { requestsPerMinute: 4 } })) },
    "pools must be a plain object",
  ],
  [
    "limits of a pool in its prototype",
    { pools: { model: { __proto__: { requestsPerMinute: 4 } } as never } },
    "pool model: must be a plain object",
  ],
  [
    "an entry of its own beside a broken pool that lists it",
    { pools: { model: {}, shared: Object.assign(Object.create({}), { models: ["model"], requestsPerMinute: 4 }) } },
    "model is in two pools: model and shared",
  ],
  [
    "an entry of its own beside a pool that names it without a list",
    { pools: { model: {}, shared: { models: "model" as never, requestsPerMinute: 4 } } },
    "model is in two pools: model and shared",
  ],
  ["models that aren't a list", { pools: { model: { models: "model" as never } } }, "pool model: models must be a list"],
  ["a limit that isn't a number", { pools: { model: { tokensPerMinute: Number.NaN } } }, "model: tokensPerMinute must be a whole number"],
])("starts no call with %s, and says why", (_, limits, message) => {
  expect(checkLimits(limits).problemWith("model")).toContain(message);
});
