/** Who an AI call is for: somebody who waits for the answer, or a background job. */
export type CallKind = "immediate" | "background";

/** What a provider allows for one model and credential. A limit that is left out isn't checked. */
export interface PoolLimits {
  callsAtOnce?: number | undefined;
  requestsPerMinute?: number | undefined;
  tokensPerMinute?: number | undefined;
}

export interface CapacityLimits {
  /** AI calls at once in the whole installation. A background turn holds its slot from its first call to its last. */
  slots: number;
  /** Slots background work never gets, even while they are idle. Users keep the same share of each pool's limits. */
  userSlots: number;
  /**
   * Slots users leave to background work while some is waiting, and its share of each pool's limits. When its next call needs more
   * tokens, they leave it that, or take turns if both don't fit in one minute.
   */
  backgroundSlots: number;
  /** Calls a background turn may make before the next one's turn. */
  callsPerTurn: number;
  /** Locales that can be in line for one pool. The next one is told `full`. With 1,000 of them each answer takes about 4 ms. */
  placesInLine: number;
  /** How long a permit lasts from its last call on: one call and saving its answer. */
  permitMs: number;
  /** By pool: one provider, model and credential. A pool that isn't here is held only by the slots. */
  pools: Readonly<Record<string, PoolLimits>>;
}

export const DEFAULT_CAPACITY_LIMITS: Readonly<CapacityLimits> = {
  slots: 8,
  userSlots: 2,
  backgroundSlots: 1,
  callsPerTurn: 5,
  placesInLine: 1_000,
  permitMs: 165_000,
  pools: {},
};

/** What each kind can count on in a limit, in proportion to the slots kept for it. */
export function sharesOf(limit: number, { slots, userSlots, backgroundSlots }: CapacityLimits): Record<CallKind, number> {
  return {
    immediate: Math.ceil((limit * userSlots) / slots),
    background: Math.max(1, Math.floor((limit * backgroundSlots) / slots)),
  };
}

/** The deployment's limits, with the defaults for those it leaves out. Throws on limits that can't all hold. */
export function capacityLimits(own: Partial<CapacityLimits> = {}): CapacityLimits {
  const limits = { ...DEFAULT_CAPACITY_LIMITS, ...own };
  const { pools, ...numbers } = limits;
  const check = (name: string, value: number): void => {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`[constellation] capacity: ${name} must be a whole number from 1 up`);
  };
  for (const [name, value] of Object.entries(numbers)) check(name, value);
  const all = Object.entries(pools).flatMap(([pool, own]) => Object.entries(own).map(([name, value]) => [`${pool}: ${name}`, value]));
  for (const [name, value] of [["slots", limits.slots], ...all] as [string, number | undefined][]) {
    if (value === undefined) continue;
    check(name, value);
    const shares = sharesOf(value, limits);
    if (shares.immediate + shares.background > value)
      throw new Error(
        `[constellation] capacity: ${name} is ${value}, too little for the shares of users (${shares.immediate}) and background work (${shares.background})`,
      );
  }
  return limits;
}

/** The right to make one AI call now. */
export interface Permit {
  id: string;
  pool: string;
  /** In epoch milliseconds. End the call before then: from that moment its slot is someone else's. */
  expiresAt: number;
}

export interface Call {
  pool: string;
  project: string;
  /** What the call will use, input and output, as well as that can be estimated. */
  tokens: number;
}

export interface ImmediateCall extends Call {
  /** The longest wait for a permit. 0 asks for one now or never. */
  waitMs: number;
}

export interface WaitingLocale {
  jobId: string;
  /** Target locale. */
  locale: string;
}

/** The first call of a turn that translates one target locale of a job. */
export interface BackgroundCall extends Call, WaitingLocale {}

/** How the permit's last call went, as far as it is known. */
export interface CallReport {
  /** What it really used. Only more than the estimate changes anything. */
  tokens?: number | undefined;
  /** The provider asked to wait this long. Nobody gets a permit for the pool until then. */
  retryAfterMs?: number | undefined;
}

/**
 * Why there is no permit now. `busy`: every slot is taken or kept for others. `rate`: a limit per minute is used up. `provider`:
 * the provider asked to wait. `too-large`: the call needs more tokens than its kind may ever use in a minute. `full`: too many
 * locales are in line for the pool already. `ended`: the permit is over, or its turn has made all its calls.
 */
export type NoPermitReason = "busy" | "rate" | "provider" | "paused" | "too-large" | "full" | "ended";

export type CapacityAnswer =
  | { granted: true; permit: Permit }
  /** `retryAfterMs`: how long nothing can change, when that is known. */
  | { granted: false; reason: NoPermitReason; retryAfterMs?: number | undefined };

export interface CapacityStatus {
  slots: number;
  /** Slots with a permit that is out. */
  inUse: Record<CallKind, number>;
  /** How many slots stayed blocked until their permit ended, because nobody gave it back. Counted since the first start. */
  blocked: Record<CallKind, number>;
  /** The last time a permit was granted or renewed. */
  lastGrantAt: Partial<Record<CallKind, number>>;
  waiting: Record<CallKind, number>;
  /** Since when the one that waits longest does. */
  waitingSince?: number | undefined;
  pausedSince?: number | undefined;
  /** Nobody gets a permit before then: another version saved the state, so what still runs isn't known, and `inUse` doesn't say. */
  closedUntil?: number | undefined;
  /** False once no permit for background work can be out, so while paused also none can start. */
  backgroundRunning: boolean;
}

/**
 * Decides who may call the AI next, for the whole installation. Every AI call needs a yes from here first, and every method can throw
 * `CapacityUnavailableError`: then make no call.
 */
export interface Capacity {
  /** A permit for one call, as soon as it is this call's turn. A caller that no longer needs it gives it back all the same. */
  acquireImmediate(call: ImmediateCall): Promise<CapacityAnswer>;
  /**
   * A permit for a turn, and its first call. Without one the locale is in line and is woken to ask again. A wake-up can get lost, so
   * ask again after a while without one: that keeps the place in line. After `too-large` or `full` the locale isn't in line. When the
   * line was full, it can ask again later.
   */
  acquireBackground(call: BackgroundCall): Promise<CapacityAnswer>;
  /** Takes a locale that has nothing left to do out of line. */
  leave(locale: WaitingLocale): Promise<void>;
  /** Asks for the turn's next call, before each one after the first. After a no, give the permit back. */
  renew(permit: Pick<Permit, "id" | "pool">, tokens: number, last?: CallReport): Promise<CapacityAnswer>;
  /** Gives the slot back. False for a permit that was over already. */
  release(permit: Pick<Permit, "id" | "pool">, last?: CallReport): Promise<boolean>;
  /** Starts no background turn until `resume`. Turns that have a permit finish, and calls users wait for go on. */
  pause(): Promise<void>;
  resume(): Promise<void>;
  status(): Promise<CapacityStatus>;
}

/** No answer about capacity, so no AI call may start. Asking again later can work. */
export class CapacityUnavailableError extends Error {
  readonly _tag = "CapacityUnavailableError" as const;
  readonly retriable = true;
  constructor(options?: ErrorOptions) {
    super("[constellation] The AI capacity can't be checked right now, so no AI call was started. Try again", options);
    this.name = "CapacityUnavailableError";
  }
}

/** The longest delay a timer takes. A longer one would go off at once. */
export const LONGEST_TIMER_MS = 2 ** 31 - 1;

/** Throws on a number that no limit could be checked against. */
export function checkCall({ tokens, waitMs = 0 }: { tokens: number; waitMs?: number }): void {
  if (!Number.isSafeInteger(tokens) || tokens < 0) throw new RangeError("[constellation] capacity: tokens must be a whole number");
  if (!Number.isFinite(waitMs) || waitMs < 0) throw new RangeError("[constellation] capacity: waitMs must be 0 or more");
}
