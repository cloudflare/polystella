import { afterEach, beforeEach, expect, it, vi } from "vitest";

import type { Capacity, CapacityAnswer } from "../src/capacity/capacity.js";
import { durableCapacity } from "../src/capacity/durable-object.js";

const { waitUntil } = vi.hoisted(() => ({ waitUntil: vi.fn<(work: Promise<unknown>) => void>() }));
vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, waitUntil }));

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

// In the workerd tests something always keeps the Worker running, so they can't tell.
it("keeps the Worker running until a slot that is granted too late is given back, and only then", async () => {
  const answers: ((answer: CapacityAnswer) => void)[] = [];
  const { promise: isReleased, resolve: released } = Promise.withResolvers<boolean>();
  const release = vi.fn(() => isReleased);
  const object = { acquireImmediate: () => new Promise((resolve) => answers.push(resolve)), release } as Partial<Capacity> as Capacity;
  const capacity = durableCapacity({ getByName: () => object });
  const call = { model: "model", project: "bookshop", tokens: 1, waitMs: 0 };
  const granted = { granted: true, permit: { id: "slot", model: "model", expiresAt: Date.now() + 165_000 } } as const;

  const inTime = capacity.acquireImmediate(call);
  answers[0]?.(granted);
  expect(await inTime).toEqual(granted);
  expect(waitUntil).not.toHaveBeenCalled();

  const refused = expect(capacity.acquireImmediate(call)).rejects.toMatchObject({ name: "CapacityUnavailableError" });
  await vi.advanceTimersByTimeAsync(10_000);
  await refused;
  expect(waitUntil).toHaveBeenCalledOnce();
  const isOver = vi.fn();
  void waitUntil.mock.calls[0]?.[0].then(isOver);
  answers[1]?.(granted);
  await vi.advanceTimersByTimeAsync(0);
  expect(release).toHaveBeenCalledWith(granted.permit);
  expect(isOver).not.toHaveBeenCalled();
  released(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(isOver).toHaveBeenCalledOnce();
});
