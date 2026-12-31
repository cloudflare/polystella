import { DurableObject } from "cloudflare:workers";
import {
  type BackgroundCall,
  type CallReport,
  type Capacity,
  type CapacityLimits,
  CapacityUnavailableError,
  type ImmediateCall,
  LONGEST_TIMER_MS,
  type Permit,
  type WaitingLocale,
  checkCall,
} from "./capacity.js";
import { CapacityCoordinator, type CapacityStore } from "./coordinator.js";
import type { BackgroundWaiter } from "./decisions.js";

const STATE = "state";
const WAITING = "waiting:";
/** How long an answer may take beyond the wait that was asked for. */
const ANSWER_MS = 10_000;

/** Its writes are started together, without an await between them, so the object's storage saves all of them or none. */
function objectStore(storage: DurableObjectStorage): CapacityStore & { alarmWentOff(): void } {
  /** The alarm that is set. Null: not known. */
  let alarm: number | undefined | null = null;
  return {
    async load() {
      const [state, waiting] = await Promise.all([storage.get(STATE), storage.list<BackgroundWaiter>({ prefix: WAITING })]);
      return { state, waiting: new Map([...waiting].map(([key, waiter]) => [key.slice(WAITING.length), waiter])) };
    },
    async save({ state, waiting }) {
      const writes: Promise<unknown>[] = [storage.put(STATE, state)];
      for (const [key, waiter] of waiting)
        writes.push(waiter === undefined ? storage.delete(WAITING + key) : storage.put(WAITING + key, waiter));
      await Promise.all(writes);
    },
    async schedule(at) {
      // Setting an alarm costs a write.
      if (at === alarm) return;
      alarm = null;
      await (at === undefined ? storage.deleteAlarm() : storage.setAlarm(at));
      alarm = at;
    },
    /** It may have been early, and then the same time has to be set again. */
    alarmWentOff() {
      alarm = null;
    },
  };
}

/**
 * The coordinator as a Durable Object with SQLite storage, one for the whole installation. A Worker exports a subclass that has its
 * limits and wakes its jobs, and reaches it through `durableCapacity`.
 */
export abstract class CapacityObject<Env = unknown> extends DurableObject<Env> implements Capacity {
  readonly #store = objectStore(this.ctx.storage);
  readonly #coordinator = new CapacityCoordinator({
    limits: this.limits(),
    wake: (locale) => this.wake(locale),
    store: this.#store,
  });

  /** Called while the object is constructed, so it can use `this.env` but no field of the subclass. */
  protected abstract limits(): Partial<CapacityLimits>;
  /** Tells a locale's worker to ask again, because a slot is kept for it for a few seconds. It may fail: then the slot is offered again. */
  protected abstract wake(locale: WaitingLocale): void | Promise<void>;

  acquireImmediate(call: ImmediateCall) {
    return this.#coordinator.acquireImmediate(call);
  }

  acquireBackground(call: BackgroundCall) {
    return this.#coordinator.acquireBackground(call);
  }

  leave(locale: WaitingLocale) {
    return this.#coordinator.leave(locale);
  }

  renew(permit: Pick<Permit, "id" | "model">, tokens: number, last?: CallReport) {
    return this.#coordinator.renew(permit, tokens, last);
  }

  release(permit: Pick<Permit, "id" | "model">, last?: CallReport) {
    return this.#coordinator.release(permit, last);
  }

  pause() {
    return this.#coordinator.pause();
  }

  resume() {
    return this.#coordinator.resume();
  }

  status() {
    return this.#coordinator.status();
  }

  override alarm(): Promise<void> {
    this.#store.alarmWentOff();
    return this.#coordinator.tick();
  }
}

/** The binding of the class above. */
export interface CapacityNamespace {
  getByName(name: string): Capacity;
}

/** The installation's coordinator, for a Worker. Whatever goes wrong on the way there is a `CapacityUnavailableError`. */
export function durableCapacity(namespace: CapacityNamespace): Capacity {
  const ask = async <T>(question: (object: Capacity) => Promise<T>, waitMs = 0): Promise<T> => {
    const { promise: silence, reject } = Promise.withResolvers<never>();
    const timer = setTimeout(() => reject(new Error("No answer from the capacity object")), Math.min(waitMs + ANSWER_MS, LONGEST_TIMER_MS));
    try {
      // A stub is broken for good after some errors, so each question gets a new one.
      return await Promise.race([question(namespace.getByName("capacity")), silence]);
    } catch (cause) {
      throw new CapacityUnavailableError({ cause });
    } finally {
      clearTimeout(timer);
    }
  };
  return {
    async acquireImmediate(call) {
      checkCall(call);
      return ask((object) => object.acquireImmediate(call), call.waitMs);
    },
    async acquireBackground(call) {
      checkCall(call);
      return ask((object) => object.acquireBackground(call));
    },
    leave: (locale) => ask((object) => object.leave(locale)),
    async renew(permit, tokens, last) {
      checkCall({ tokens });
      return ask((object) => object.renew(permit, tokens, last));
    },
    release: (permit, last) => ask((object) => object.release(permit, last)),
    pause: () => ask((object) => object.pause()),
    resume: () => ask((object) => object.resume()),
    status: () => ask((object) => object.status()),
  };
}
