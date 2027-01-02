import { durableCapacity } from "@cloudflare/polystella-constellation/cloudflare/jobs";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { defineCapacityFailureScenario } from "../../packages/constellation/tests/scenarios/capacity-failures.js";
import { startInWorkerd } from "./capacity-world.js";
import { TestCapacity } from "./fixture/worker.js";

const DAY_MS = 86_400_000;

// Every step is a call to the object, and a busy CI machine takes ten times as long.
vi.setConfig({ testTimeout: 60_000 });

// Ahead of the real clock, so no alarm goes off by itself.
beforeEach(() => void vi.useFakeTimers({ now: Date.now() + DAY_MS }));
afterEach(() => void vi.useRealTimers());

// The built package in its Durable Object: the same scenario as packages/constellation/tests/capacity-failures.test.ts.
defineCapacityFailureScenario(startInWorkerd, "in workerd", 6);

describe("the way to a capacity object that fails", () => {
  const call = { model: "model", project: "bookshop", tokens: 1 };
  const unavailable = { name: "CapacityUnavailableError", retriable: true };
  const permit = { id: "permit", model: "model" };
  const locale = { jobId: "job", locale: "pt-PT" };

  it("answers every question with the retriable error, also when the object can't start", async () => {
    await startInWorkerd({});
    const limits = vi.spyOn(TestCapacity.prototype as unknown as { limits(): unknown }, "limits").mockImplementation(() => {
      throw new Error("a setting that can't be read");
    });
    const capacity = durableCapacity(env.CAPACITY);
    for (const question of [
      () => capacity.acquireImmediate({ ...call, waitMs: 0 }),
      () => capacity.acquireBackground({ ...call, ...locale }),
      () => capacity.renew(permit, 1),
      () => capacity.release(permit),
      () => capacity.leave(locale),
      () => capacity.pause(),
      () => capacity.resume(),
      () => capacity.status(),
    ])
      await expect(question()).rejects.toMatchObject(unavailable);
    limits.mockRestore();
  });

  // Real timers, because fake ones cut a delay this long down to nothing, which workerd doesn't.
  it("lets a user wait as long as a number can say", async () => {
    vi.useRealTimers();
    const world = await startInWorkerd({});
    const held = [];
    for (let index = 0; index < 8; index += 1) held.push(await world.capacity.acquireImmediate({ ...call, waitMs: 0 }));
    const waiting = world.capacity.acquireImmediate({ ...call, waitMs: Number.MAX_SAFE_INTEGER });
    waiting.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 200));
    const first = held[0];
    if (first?.granted) await world.capacity.release(first.permit);
    await expect(waiting).resolves.toMatchObject({ granted: true });
  });

  it("turns away a user who waits when the object goes down", async () => {
    const world = await startInWorkerd({});
    for (let index = 0; index < 8; index += 1) await world.capacity.acquireImmediate({ ...call, waitMs: 0 });
    const waiting = expect(world.capacity.acquireImmediate({ ...call, waitMs: 60_000 })).rejects.toMatchObject(unavailable);
    await world.capacity.status();
    await world.restart();
    await waiting;
  });
});
