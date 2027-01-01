/** Who an AI call is for: somebody who waits for the answer, or a background job. */
export type CallKind = "immediate" | "background";

/** What a provider allows for the models of one pool together. A limit that is left out isn't checked. */
export interface PoolLimits {
  /** Who shares the limits. Left out, the pool's name is its only model. */
  models?: readonly string[];
  callsAtOnce?: number;
  requestsPerMinute?: number;
  tokensPerMinute?: number;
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
  /**
   * By pool. Without any, only the slots count. As soon as there is one, each model that is called has to be in exactly one: with
   * `{}` only the slots hold it. Keep a pool's name when you take models out. Under a new name their last calls still count where the
   * others of the pool are, but are forgotten when none of those is left.
   */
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

/** A deployment's limits, ready to use. */
export interface CheckedLimits {
  /** With the defaults for those that were left out. */
  limits: CapacityLimits;
  /** The pool a model's calls count in. Undefined: it isn't in exactly one. */
  poolOf(model: string): string | undefined;
  /** Every model that is in a pool. */
  models: string[];
  /**
   * Why no call to the model may start, for whoever runs the app. Undefined: nothing is wrong. A mistake never means "no limit", and
   * stops only the models it is about.
   */
  problemWith(model: string): string | undefined;
}

/** Only a plain object: what a `Map` or a prototype holds isn't in its entries, so a limit in there would be missed. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/**
 * A copy that a Durable Object can send, which not every object is. `checkLimits` finds the same mistakes in it: what can't be sent
 * becomes null, which no setting may be.
 */
export function sendableLimits(own: unknown): unknown {
  const value = (given: unknown) => (["object", "function", "symbol"].includes(typeof given) ? null : given);
  const models = (given: unknown) => (Array.isArray(given) ? Array.from(given as unknown[], value) : value(given));
  const record = (given: unknown, copyOf: (inner: unknown, name: string) => unknown) =>
    isRecord(given) ? Object.fromEntries(Object.entries(given).map(([name, inner]) => [name, copyOf(inner, name)])) : null;
  const pool = (given: unknown) => {
    const copy = record(given, (inner, name) => (name === "models" ? models(inner) : value(inner)));
    const fields = Object(given) as Record<string, unknown>;
    // Its models can have an entry of their own too. A list with a name on it is no plain object, and still says them.
    return copy ?? ("models" in fields ? Object.assign([], { models: models(fields.models) }) : null);
  };
  return record(own, (inner, name) => (name === "pools" ? record(inner, pool) : value(inner)));
}

const POOL_LIMITS = ["callsAtOnce", "requestsPerMinute", "tokensPerMinute"];

/** An undefined limit is a mistake too: it can come from a variable that isn't set. */
function wrongNumber(values: Record<string, unknown>, known: string[]): string | undefined {
  for (const [name, value] of Object.entries(values)) {
    if (!known.includes(name)) return `${name} is not a limit`;
    if (!Number.isSafeInteger(value) || Number(value) < 1) return `${name} must be a whole number from 1 up`;
  }
  return undefined;
}

function tooSmallToShare(values: Record<string, unknown>, limits: CapacityLimits): string | undefined {
  for (const [name, value] of Object.entries(values)) {
    const { immediate, background } = sharesOf(Number(value), limits);
    if (immediate + background > Number(value))
      return `${name} is ${String(value)}, too little for the shares of users (${immediate}) and background work (${background})`;
  }
  return undefined;
}

/** Never throws, so a mistake in the limits stops AI calls and not the app. */
export function checkLimits(own: Partial<CapacityLimits> = {}): CheckedLimits {
  const given: Partial<CapacityLimits> = isRecord(own) ? own : {};
  const { pools: ownPools, ...ownNumbers } = given;
  const { pools: noPools, ...defaults } = DEFAULT_CAPACITY_LIMITS;
  const numbers = { ...defaults, ...ownNumbers };
  const problem =
    (isRecord(own) ? undefined : "limits must be a plain object") ??
    ("pools" in given && !isRecord(ownPools) ? "pools must be a plain object" : undefined) ??
    wrongNumber(ownNumbers, Object.keys(defaults)) ??
    tooSmallToShare({ slots: numbers.slots }, { ...numbers, pools: noPools });
  // With a mistake here no call starts, but what still runs has to be counted somehow.
  const limits = { ...(problem === undefined ? numbers : defaults), pools: isRecord(ownPools) ? ownPools : noPools };

  const pools = Object.entries<unknown>(limits.pools).map(([name, pool]) => {
    // Read from a broken pool too: a model it names must not run on another entry alone.
    const { models = [name], ...values } = Object(pool) as Record<string, unknown>;
    return {
      name,
      models: Array.isArray(models) ? (models as unknown[]) : [name, models],
      problem:
        (isRecord(pool) ? undefined : "must be a plain object") ??
        (Array.isArray(models) ? undefined : "models must be a list") ??
        wrongNumber(values, POOL_LIMITS) ??
        tooSmallToShare(values, limits),
    };
  });
  const poolNames = new Map<unknown, string | undefined>();
  for (const { name, models } of pools) for (const model of new Set(models)) poolNames.set(model, poolNames.has(model) ? undefined : name);
  return {
    limits,
    poolOf: (model) => poolNames.get(model),
    models: [...poolNames.keys()].filter((model) => typeof model === "string"),
    problemWith(model) {
      if (problem !== undefined || pools.length === 0) return problem;
      const [pool, other] = pools.filter(({ models }) => models.includes(model));
      if (pool === undefined) return `${model} is in no pool`;
      if (other !== undefined) return `${model} is in two pools: ${pool.name} and ${other.name}`;
      return pool.problem && `pool ${pool.name}: ${pool.problem}`;
    },
  };
}

/** The right to make one AI call now. */
export interface Permit {
  id: string;
  model: string;
  /** In epoch milliseconds. End the call before then: from that moment its slot is someone else's. */
  expiresAt: number;
}

export interface Call {
  /** The model's id. */
  model: string;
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
  /** The provider asked to wait this long. Nobody gets a permit for the model's pool until then. */
  retryAfterMs?: number | undefined;
}

/**
 * Why there is no permit now. `busy`: every slot is taken or kept for others. `rate`: a limit per minute is used up. `provider`:
 * the provider asked to wait. `too-large`: the call needs more tokens than its kind may ever use in a minute. `full`: too many
 * locales are in line for the pool already. `misconfigured`: in the limits the coordinator runs with, the model has no pool or there
 * is a mistake. During a deploy those can still be the old ones. `ended`: the permit is over, or its turn has made all its calls.
 */
export type NoPermitReason = "busy" | "rate" | "provider" | "paused" | "too-large" | "full" | "misconfigured" | "ended";

export type CapacityAnswer =
  | { granted: true; permit: Permit }
  /** `retryAfterMs`: how long nothing can change, when that is known. */
  | { granted: false; reason: NoPermitReason; retryAfterMs?: number | undefined };

export interface CapacityStatus {
  /** What the coordinator really runs with, for `checkLimits`: a copy of what it was given. During a deploy that can be older than what the app has. */
  limits: Partial<CapacityLimits>;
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
   * ask again after a while without one: that keeps the place in line. After `too-large`, `full` or `misconfigured` the locale isn't
   * in line, so nobody wakes it. After the last two it can ask again later.
   */
  acquireBackground(call: BackgroundCall): Promise<CapacityAnswer>;
  /** Takes a locale that has nothing left to do out of line. */
  leave(locale: WaitingLocale): Promise<void>;
  /** Asks for the turn's next call, before each one after the first. After a no, give the permit back. */
  renew(permit: Pick<Permit, "id" | "model">, tokens: number, last?: CallReport): Promise<CapacityAnswer>;
  /** Gives the slot back. False for a permit that was over already. */
  release(permit: Pick<Permit, "id" | "model">, last?: CallReport): Promise<boolean>;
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
