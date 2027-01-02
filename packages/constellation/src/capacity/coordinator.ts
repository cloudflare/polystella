import {
  type BackgroundCall,
  type CallReport,
  type Capacity,
  type CapacityAnswer,
  type CapacityLimits,
  type CapacityStatus,
  type CheckedLimits,
  CapacityUnavailableError,
  type ImmediateCall,
  LONGEST_TIMER_MS,
  type Permit,
  type WaitingLocale,
  checkCall,
  checkLimits,
  sendableLimits,
} from "./capacity.js";
import { type CapacityChanges, CapacityDecisions, type LoadedCapacity } from "./decisions.js";

/** How soon to look again after a failure, so work that waits goes on by itself. */
const AFTER_FAILURE_MS = 10_000;

/** Where a host keeps the coordinator's state, and how it calls it back. */
export interface CapacityStore {
  /** `state` is undefined only when nothing was ever saved. */
  load(): Promise<LoadedCapacity>;
  /** Saves everything or nothing. */
  save(changes: CapacityChanges): Promise<void>;
  /** Calls `tick` at this time, in epoch milliseconds, instead of any time set before. Undefined: not at all. */
  schedule(at?: number): Promise<void>;
}

export interface CapacityOptions {
  limits?: Partial<CapacityLimits> | undefined;
  /** Tells a locale's worker to ask again, because a slot is kept for it for a few seconds. It may fail: then the slot is offered again. */
  wake: (locale: WaitingLocale) => void | Promise<void>;
}

/**
 * The one coordinator of an installation. It runs one operation at a time, and nobody hears of a change before that is saved. When
 * anything fails it forgets what it had in memory, whether or not the save got through, and starts again from what was saved.
 */
export class CapacityCoordinator implements Capacity {
  readonly #ownLimits: Partial<CapacityLimits>;
  readonly #limits: CheckedLimits;
  readonly #store: CapacityStore;
  readonly #wake: CapacityOptions["wake"];
  #decisions: CapacityDecisions | undefined;
  #last: Promise<unknown> = Promise.resolve();
  /** Turns away the users who wait for a permit. */
  readonly #waiting = new Set<(error: Error) => void>();
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor({ limits = {}, wake, store }: CapacityOptions & { store: CapacityStore }) {
    this.#ownLimits = limits;
    this.#limits = checkLimits(limits);
    this.#store = store;
    this.#wake = wake;
  }

  async acquireImmediate(call: ImmediateCall): Promise<CapacityAnswer> {
    checkCall(call);
    const { promise, resolve, reject } = Promise.withResolvers<CapacityAnswer>();
    const joined = this.#run((decisions, now) => {
      // Only from its own step on, or a failure before it would turn the caller away and leave its place in line behind.
      this.#waiting.add(reject);
      decisions.acquireImmediate(call, resolve, now);
    });
    try {
      const [answer] = await Promise.all([promise, joined]);
      return answer;
    } finally {
      this.#waiting.delete(reject);
    }
  }

  async acquireBackground(call: BackgroundCall): Promise<CapacityAnswer> {
    checkCall(call);
    return this.#run((decisions, now) => decisions.acquireBackground(call, now));
  }

  leave(locale: WaitingLocale): Promise<void> {
    return this.#run((decisions) => decisions.leave(locale));
  }

  async renew(permit: Pick<Permit, "id" | "model">, tokens: number, last: CallReport = {}): Promise<CapacityAnswer> {
    checkCall({ tokens });
    return this.#run((decisions, now) => decisions.renew(permit, tokens, last, now));
  }

  release(permit: Pick<Permit, "id" | "model">, last: CallReport = {}): Promise<boolean> {
    return this.#run((decisions, now) => decisions.release(permit, last, now));
  }

  pause(): Promise<void> {
    return this.#run((decisions, now) => decisions.pause(now));
  }

  resume(): Promise<void> {
    return this.#run((decisions) => decisions.resume());
  }

  status(): Promise<CapacityStatus> {
    return this.#run((decisions, now) => ({
      limits: sendableLimits(this.#ownLimits) as Partial<CapacityLimits>,
      ...decisions.status(now),
    }));
  }

  /** Gives out what became free by time alone. */
  tick(): Promise<void> {
    return this.#run(() => undefined);
  }

  #run<T>(operation: (decisions: CapacityDecisions, now: number) => T): Promise<T> {
    const result = this.#last.then(() => this.#step(operation));
    this.#last = result.catch(() => undefined);
    return result;
  }

  async #step<T>(operation: (decisions: CapacityDecisions, now: number) => T): Promise<T> {
    try {
      const saved = this.#decisions === undefined ? await this.#store.load() : undefined;
      // shortcut: trusts the system clock, so a jump forward ends permits early, once. Use elapsed time if a host's clock ever jumps.
      const now = Date.now();
      if (saved) this.#decisions = new CapacityDecisions(this.#limits, saved, now);
      const decisions = this.#decisions as CapacityDecisions;
      const result = decisions.step(now, () => operation(decisions, now));
      const changes = decisions.takeChanges(now);
      const { answers, woken } = decisions.takeNews();
      // Both are started before anything is awaited, so a Durable Object saves them together.
      await Promise.all([changes && this.#store.save(changes), this.#store.schedule(decisions.nextChangeAt("background", now))]);
      for (const answer of answers) answer();
      this.#setTimer(decisions.nextChangeAt("immediate", now), now);
      for (const locale of woken)
        void Promise.resolve(locale)
          .then(this.#wake)
          .catch(() => undefined);
      return result;
    } catch (cause) {
      const error = new CapacityUnavailableError({ cause });
      this.#decisions = undefined;
      this.#setTimer(undefined, 0);
      for (const turnAway of this.#waiting) turnAway(error);
      await this.#store.schedule(Date.now() + AFTER_FAILURE_MS).catch(() => undefined);
      throw error;
    }
  }

  /** Users wait on an open request, so a timer is enough for them. */
  #setTimer(at: number | undefined, now: number): void {
    clearTimeout(this.#timer);
    this.#timer =
      at === undefined ? undefined : setTimeout(() => void this.tick().catch(() => undefined), Math.min(at - now, LONGEST_TIMER_MS));
  }
}
