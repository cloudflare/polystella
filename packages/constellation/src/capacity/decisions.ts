import {
  type BackgroundCall,
  type Call,
  type CallKind,
  type CallReport,
  type CapacityAnswer,
  type CapacityLimits,
  type CapacityStatus,
  type ImmediateCall,
  type Permit,
  type WaitingLocale,
  sharesOf,
} from "./capacity.js";

const MINUTE_MS = 60_000;
/** With more entries than this, calls of the same second share one, so the saved state stays small at any speed. */
const EXACT_ENTRIES = 200;
/** How long a slot is kept for a locale that was woken to take it. */
const OFFER_MS = 10_000;
/** After so many offers it didn't take, a locale is out of line until it asks again. */
const MAX_MISSED_OFFERS = 3;
/** How long one that isn't waiting keeps its place in the order of turns. Later it joins at the end. */
const TURNS_KEPT_MS = 300_000;
/** The longest wait a provider can ask for. A nonsense value would otherwise close its pool for good. */
const LONGEST_PROVIDER_WAIT_MS = 86_400_000;

interface Waiter extends Call {
  /** Its place in line. Grows with every turn that is given out, and never falls behind the clock. */
  turn: number;
  since: number;
}

interface ImmediateWaiter extends Waiter {
  until: number;
  answer: (answer: CapacityAnswer) => void;
}

export interface BackgroundWaiter extends Waiter, WaitingLocale {
  missedOffers: number;
}

interface HeldPermit extends Permit {
  kind: CallKind;
  /** Of its last call. */
  tokens: number;
  calls: number;
  /** The locale it is kept for and that hasn't come for it yet. No call has been made with it. */
  offeredTo?: BackgroundWaiter | undefined;
}

interface StartedCalls {
  kind: CallKind;
  /** They count for a minute from then on. */
  at: number;
  requests: number;
  tokens: number;
}

const VERSION = 1;

/**
 * What survives a restart, apart from who is in line. `pausedAt`, `reservedUntil` and `providerWaits` keep their place and meaning in
 * every version.
 */
export interface SavedCapacity {
  version: typeof VERSION;
  pausedAt?: number | undefined;
  /** No permit lasts longer than this. */
  reservedUntil: number;
  /** The end of each provider's own "wait this long". */
  providerWaits: [pool: string, until: number][];
  closedUntil: number;
  lastTurn: number;
  permits: HeldPermit[];
  /** The calls of the last minute. */
  started: [pool: string, calls: StartedCalls[]][];
  turns: [who: string, turn: number][];
  lastGrantAt: Partial<Record<CallKind, number>>;
  blocked: Record<CallKind, number>;
}

export interface LoadedCapacity {
  state: unknown;
  waiting: ReadonlyMap<string, BackgroundWaiter>;
}

export interface CapacityChanges {
  state: SavedCapacity;
  /** Only the places in line that changed. Undefined: no longer in line. */
  waiting: ReadonlyMap<string, BackgroundWaiter | undefined>;
}

/** The first in line for each pool, by kind. Nobody overtakes them, or small calls could keep a large one out for good. */
interface FirstInLine {
  immediate: ReadonlyMap<string, ImmediateWaiter>;
  background: ReadonlyMap<string, BackgroundWaiter>;
}

const localeKey = ({ jobId, locale }: WaitingLocale): string => JSON.stringify([jobId, locale]);
const total = (load: Record<CallKind, number>): number => load.immediate + load.background;
const isCurrent = (state: unknown): state is SavedCapacity =>
  typeof state === "object" && state !== null && "version" in state && state.version === VERSION;
const isTime = (value: unknown): value is number => Number.isFinite(value);
const isWait = (entry: unknown): entry is [string, number] => Array.isArray(entry) && typeof entry[0] === "string" && isTime(entry[1]);

/** Every decision about capacity, as plain state and explicit times. It saves nothing itself: `CapacityCoordinator` does, before it answers. */
export class CapacityDecisions {
  readonly #limits: CapacityLimits;
  #pausedAt: number | undefined;
  /** Nothing is granted before this. */
  #closedUntil = 0;
  #lastTurn = 0;
  readonly #permits = new Map<string, HeldPermit>();
  readonly #providerWaits = new Map<string, number>();
  readonly #started = new Map<string, StartedCalls[]>();
  /** When a project, a job or a kind of call last got a turn, as its place in the order. The one with the oldest goes first. */
  #turns = new Map<string, number>();
  readonly #lastGrantAt: Partial<Record<CallKind, number>> = {};
  readonly #blocked: Record<CallKind, number> = { immediate: 0, background: 0 };
  readonly #immediate = new Set<ImmediateWaiter>();
  readonly #background = new Map<string, BackgroundWaiter>();

  #isChanged = false;
  #changedWaiting = new Set<string>();
  #offered: HeldPermit[] = [];
  #answers: (() => void)[] = [];

  constructor(limits: CapacityLimits, { state, waiting }: LoadedCapacity, now: number) {
    this.#limits = limits;
    if (state === undefined) return;
    if (isCurrent(state)) {
      this.#pausedAt = state.pausedAt;
      this.#closedUntil = state.closedUntil;
      this.#lastTurn = state.lastTurn;
      this.#permits = new Map(state.permits.map((permit) => [permit.id, permit]));
      this.#providerWaits = new Map(state.providerWaits);
      this.#started = new Map(state.started);
      this.#turns = new Map(state.turns);
      this.#lastGrantAt = state.lastGrantAt;
      this.#blocked = state.blocked;
      this.#background = new Map(waiting);
      this.#expire(now);
      // The limits may be lower than when this was saved.
      this.#recheckOffers(now);
      for (const waiter of this.#background.values()) if (this.#isTooLarge(waiter, "background")) this.leave(waiter);
      return;
    }
    // Another version's permits can't be read, so everything counts as taken until they are over. Its calls of the last minute can't
    // either. Who was in line asks again.
    const { pausedAt, reservedUntil, providerWaits } = (state ?? {}) as Partial<Record<keyof SavedCapacity, unknown>>;
    this.#pausedAt = isTime(pausedAt) ? pausedAt : undefined;
    this.#closedUntil = Math.max(now + MINUTE_MS, isTime(reservedUntil) ? reservedUntil : now + limits.permitMs);
    this.#providerWaits = new Map(Array.isArray(providerWaits) ? providerWaits.filter(isWait) : []);
    this.#changedWaiting = new Set(waiting.keys());
    this.#isChanged = true;
  }

  /** Runs one operation at `now`, with everything that became free before it given out first. */
  step<T>(now: number, operation: () => T): T {
    this.#expire(now);
    // Too late for them, even when there is room by now.
    this.#refuse(({ until }) => until < now, now);
    this.#handOut(now);
    const result = operation();
    // Whoever is refused may have held up others.
    do this.#handOut(now);
    // As if nobody else wanted anything: only when even that is too late can nothing free up in time.
    while (this.#refuse((waiter) => waiter.until <= now || (this.#opensAt(waiter, "immediate", now) ?? Infinity) > waiter.until, now));
    return result;
  }

  acquireImmediate(call: ImmediateCall, answer: (answer: CapacityAnswer) => void, now: number): void {
    if (this.#isTooLarge(call, "immediate")) {
      this.#answers.push(() => answer({ granted: false, reason: "too-large" }));
      return;
    }
    const { pool, project, tokens, waitMs } = call;
    const waiter = { pool, project, tokens, turn: this.#nextTurn(now), since: now, until: now + waitMs, answer };
    this.#immediate.add(waiter);
    this.#joinTurns("immediate", waiter);
  }

  acquireBackground(call: BackgroundCall, now: number): CapacityAnswer {
    if (this.#isTooLarge(call, "background")) {
      this.leave(call);
      return { granted: false, reason: "too-large" };
    }
    const key = localeKey(call);
    this.#withdrawOffers(({ pool, tokens }, to) => localeKey(to) === key && (pool !== call.pool || tokens < call.tokens));
    const kept = this.#collectOffer(key, call.tokens, now);
    if (kept) return kept;
    const known = this.#background.get(key);
    if (known?.pool !== call.pool && this.#isLineFull(call.pool)) {
      this.leave(call);
      return { granted: false, reason: "full" };
    }
    // Asking again with nothing new saves nothing.
    if (known?.pool !== call.pool || known.tokens !== call.tokens || known.missedOffers > 0) {
      const { pool, project, tokens, jobId, locale } = call;
      const { turn, since } = known ?? { turn: this.#nextTurn(now), since: now };
      this.#line({ pool, project, tokens, jobId, locale, turn, since, missedOffers: 0 });
    }
    this.#handOut(now);
    const offered = this.#collectOffer(key, call.tokens, now);
    if (offered) return offered;
    return this.#pausedAt === undefined ? this.#refusal(call, "background", now) : { granted: false, reason: "paused" };
  }

  leave(locale: WaitingLocale): void {
    const key = localeKey(locale);
    this.#withdrawOffers((_, to) => localeKey(to) === key);
    if (!this.#background.delete(key)) return;
    this.#changedWaiting.add(key);
    this.#isChanged = true;
  }

  renew(which: Pick<Permit, "id" | "pool">, tokens: number, last: CallReport, now: number): CapacityAnswer {
    const permit = this.#reported(which, last, now);
    if (permit === undefined || permit.calls >= (permit.kind === "immediate" ? 1 : this.#limits.callsPerTurn))
      return { granted: false, reason: "ended" };
    const call = { pool: permit.pool, tokens };
    if (this.#isTooLarge(call, permit.kind)) return { granted: false, reason: "too-large" };
    if (this.#opensAt(call, permit.kind, now, this.#rivalOf(call.pool, permit.kind)) !== now) return this.#refusal(call, permit.kind, now);
    permit.calls += 1;
    this.#turns.set(kindName(permit.kind, permit.pool), this.#nextTurn(now));
    return this.#startCall(permit, tokens, now);
  }

  release(which: Pick<Permit, "id" | "pool">, last: CallReport, now: number): boolean {
    const permit = this.#reported(which, last, now);
    if (permit === undefined) return false;
    this.#permits.delete(permit.id);
    this.#isChanged = true;
    return true;
  }

  pause(now: number): void {
    this.#pausedAt ??= now;
    this.#withdrawOffers(() => true);
    this.#isChanged = true;
  }

  resume(): void {
    this.#pausedAt = undefined;
    this.#isChanged = true;
  }

  status(now: number): CapacityStatus {
    const isClosed = this.#closedUntil > now;
    const inUse = this.#holding((permit) => permit.offeredTo === undefined);
    const offered = [...this.#permits.values()].flatMap(({ offeredTo }) => offeredTo ?? []);
    const waiting = [...this.#background.values(), ...offered, ...this.#immediate];
    return {
      slots: this.#limits.slots,
      inUse,
      blocked: { ...this.#blocked },
      lastGrantAt: { ...this.#lastGrantAt },
      waiting: { immediate: this.#immediate.size, background: waiting.length - this.#immediate.size },
      waitingSince: waiting.length > 0 ? Math.min(...waiting.map(({ since }) => since)) : undefined,
      pausedSince: this.#pausedAt,
      closedUntil: isClosed ? this.#closedUntil : undefined,
      backgroundRunning: isClosed || inUse.background > 0,
    };
  }

  /** The next moment at which time alone can change something for those of `kind` who wait. */
  nextChangeAt(kind: CallKind, now: number): number | undefined {
    const first = [...this.#firstInLine()[kind].values()];
    const times = first.flatMap((waiter) => this.#opensAt(waiter, kind, now, this.#rivalOf(waiter.pool, kind)) ?? []);
    for (const { expiresAt, offeredTo } of this.#permits.values())
      if (first.length > 0 || (kind === "background" && offeredTo)) times.push(expiresAt);
    if (kind === "immediate") for (const { until } of this.#immediate) times.push(until);
    const next = times.reduce((least, at) => (at > now ? Math.min(least, at) : least), Infinity);
    if (next < Infinity) return next;
    // Then only users who wait hold it up, and they are gone after a crash.
    return kind === "background" && first.length > 0 ? now + MINUTE_MS : undefined;
  }

  /** What to save before anybody hears of this step. */
  takeChanges(now: number): CapacityChanges | undefined {
    if (!this.#isChanged) return undefined;
    const waiting = new Map([...this.#changedWaiting].map((key) => [key, this.#background.get(key)]));
    const names = new Set([...this.#background.values()].flatMap((waiter) => allTurnNames("background", waiter)));
    this.#turns = new Map([...this.#turns].filter(([name, turn]) => turn > now - TURNS_KEPT_MS || names.has(name)));
    this.#isChanged = false;
    this.#changedWaiting = new Set();
    const permits = [...this.#permits.values()];
    return {
      waiting,
      state: {
        version: VERSION,
        pausedAt: this.#pausedAt,
        reservedUntil: Math.max(this.#closedUntil, ...permits.map(({ expiresAt }) => expiresAt)),
        providerWaits: [...this.#providerWaits],
        closedUntil: this.#closedUntil,
        lastTurn: this.#lastTurn,
        permits,
        started: [...this.#started],
        turns: [...this.#turns],
        lastGrantAt: this.#lastGrantAt,
        blocked: this.#blocked,
      },
    };
  }

  /** Who to tell, once this step is saved. */
  takeNews(): { answers: (() => void)[]; woken: WaitingLocale[] } {
    const answers = this.#answers;
    // Without those that were taken back in the same step.
    const offers = this.#offered.filter(({ id }) => this.#permits.has(id));
    const woken = offers.flatMap(({ offeredTo }) => (offeredTo ? { jobId: offeredTo.jobId, locale: offeredTo.locale } : []));
    this.#answers = [];
    this.#offered = [];
    return { answers, woken };
  }

  #expire(now: number): void {
    for (const permit of this.#permits.values()) {
      if (permit.expiresAt > now) continue;
      this.#permits.delete(permit.id);
      this.#isChanged = true;
      const { offeredTo } = permit;
      if (offeredTo === undefined) this.#blocked[permit.kind] += 1;
      else if (offeredTo.missedOffers + 1 < MAX_MISSED_OFFERS)
        this.#line({ ...offeredTo, turn: this.#nextTurn(now), missedOffers: offeredTo.missedOffers + 1 });
    }
    for (const [pool, until] of this.#providerWaits) if (until <= now) this.#providerWaits.delete(pool);
    for (const [pool, started] of this.#started) {
      const lastMinute = started.filter(({ at }) => at + MINUTE_MS > now);
      if (lastMinute.length > 0) this.#started.set(pool, lastMinute);
      else this.#started.delete(pool);
    }
  }

  /** Puts those back in line that no longer fit. */
  #recheckOffers(now: number): void {
    const offers = [...this.#permits.values()].flatMap((offer) => (offer.offeredTo ? { offer, to: offer.offeredTo } : []));
    for (const { offer } of offers) this.#permits.delete(offer.id);
    for (const { offer, to } of offers) {
      if (this.#fits(this.#limits.slots, this.#holding(), "background", 1) && this.#poolHasRoom(to, "background", now))
        this.#permits.set(offer.id, offer);
      else this.#line(to);
    }
  }

  /** Gives out what fits now: users first, apart from what they leave to background work. */
  #handOut(now: number): void {
    while (now >= this.#closedUntil) {
      const held = this.#holding();
      if (total(held) >= this.#limits.slots) return;
      const first = this.#firstInLine();
      const immediate = this.#nextInLine("immediate", first.immediate, first.background, now);
      const background = this.#nextInLine("background", first.background, first.immediate, now);
      if (immediate && this.#fits(this.#limits.slots, held, "immediate", 1, background && 1)) this.#grant(immediate, now);
      else if (background && this.#fits(this.#limits.slots, held, "background", 1)) this.#offer(background, now);
      else return;
    }
  }

  #grant(waiter: ImmediateWaiter, now: number): void {
    this.#immediate.delete(waiter);
    const permit = this.#newPermit("immediate", waiter);
    const answer = this.#startCall(permit, waiter.tokens, now);
    this.#answers.push(() => waiter.answer(answer));
    this.#takeTurn("immediate", waiter, now);
  }

  #offer(waiter: BackgroundWaiter, now: number): void {
    const key = localeKey(waiter);
    this.#background.delete(key);
    this.#changedWaiting.add(key);
    const permit = this.#newPermit("background", waiter);
    permit.offeredTo = waiter;
    permit.expiresAt = now + OFFER_MS;
    this.#offered.push(permit);
    this.#takeTurn("background", waiter, now);
  }

  #newPermit(kind: CallKind, { pool, tokens }: Call): HeldPermit {
    const permit: HeldPermit = { id: crypto.randomUUID(), kind, pool, tokens, calls: 1, expiresAt: 0 };
    this.#permits.set(permit.id, permit);
    this.#isChanged = true;
    return permit;
  }

  #collectOffer(key: string, tokens: number, now: number): CapacityAnswer | undefined {
    const permit = [...this.#permits.values()].find(({ offeredTo }) => offeredTo && localeKey(offeredTo) === key);
    if (permit === undefined) return undefined;
    permit.offeredTo = undefined;
    permit.expiresAt = now;
    return this.#startCall(permit, tokens, now);
  }

  /** Back to their places in line. */
  #withdrawOffers(which: (permit: HeldPermit, to: BackgroundWaiter) => boolean): void {
    for (const permit of this.#permits.values()) {
      const { offeredTo } = permit;
      if (offeredTo === undefined || !which(permit, offeredTo)) continue;
      this.#permits.delete(permit.id);
      this.#line(offeredTo);
    }
  }

  #startCall(permit: HeldPermit, tokens: number, now: number): CapacityAnswer {
    permit.tokens = tokens;
    permit.expiresAt = Math.max(permit.expiresAt, now + this.#limits.permitMs);
    this.#count(permit, 1, tokens, now);
    this.#lastGrantAt[permit.kind] = now;
    return { granted: true, permit: { id: permit.id, pool: permit.pool, expiresAt: permit.expiresAt } };
  }

  #count({ pool, kind }: HeldPermit, requests: number, tokens: number, now: number): void {
    const started = this.#started.get(pool) ?? [];
    this.#started.set(pool, started);
    // Rounded up: a call may count for longer than a minute, never shorter.
    const at = started.length < EXACT_ENTRIES ? now : Math.ceil(now / 1_000) * 1_000;
    const same = started.find((calls) => calls.at === at && calls.kind === kind);
    if (same) {
      same.requests += requests;
      same.tokens += tokens;
    } else started.push({ kind, at, requests, tokens });
    this.#isChanged = true;
  }

  /** The permit, unless it is over, with what is known now about its last call. A provider's wait counts whoever reports it. */
  #reported(which: Pick<Permit, "id" | "pool">, { tokens = 0, retryAfterMs = 0 }: CallReport, now: number): HeldPermit | undefined {
    const permit = this.#permits.get(which.id);
    if (retryAfterMs > 0) {
      // What the caller says counts only when the permit is over.
      const pool = permit?.pool ?? which.pool;
      const until = now + Math.min(retryAfterMs, LONGEST_PROVIDER_WAIT_MS);
      this.#providerWaits.set(pool, Math.max(this.#providerWaits.get(pool) ?? 0, until));
      this.#withdrawOffers((permit) => permit.pool === pool);
      this.#isChanged = true;
    }
    if (permit === undefined || permit.offeredTo) return undefined;
    const used = Math.min(tokens, Number.MAX_SAFE_INTEGER);
    if (used > permit.tokens) {
      this.#count(permit, 0, used - permit.tokens, now);
      permit.tokens = used;
      this.#recheckOffers(now);
    }
    return permit;
  }

  #refuse(which: (waiter: ImmediateWaiter) => boolean, now: number): boolean {
    const refused = [...this.#immediate].filter(which);
    for (const waiter of refused) {
      this.#immediate.delete(waiter);
      const refusal = this.#refusal(waiter, "immediate", now);
      this.#answers.push(() => waiter.answer(refusal));
    }
    return refused.length > 0;
  }

  #refusal(call: Pick<Call, "pool" | "tokens">, kind: CallKind, now: number): CapacityAnswer {
    const opensAt = this.#opensAt(call, kind, now, this.#rivalOf(call.pool, kind));
    if (opensAt === now) return { granted: false, reason: "busy" };
    const isBlocked = (this.#providerWaits.get(call.pool) ?? 0) > now;
    return {
      granted: false,
      reason: isBlocked ? "provider" : this.#closedUntil > now ? "busy" : "rate",
      ...(opensAt === undefined ? {} : { retryAfterMs: opensAt - now }),
    };
  }

  #isTooLarge({ pool, tokens }: Pick<Call, "pool" | "tokens">, kind: CallKind): boolean {
    const limit = this.#limits.pools[pool]?.tokensPerMinute;
    return limit !== undefined && tokens > (kind === "immediate" ? limit : limit - sharesOf(limit, this.#limits).immediate);
  }

  #isLineFull(pool: string): boolean {
    return [...this.#background.values()].filter((waiter) => waiter.pool === pool).length >= this.#limits.placesInLine;
  }

  /** Whose turn it is among those whose pool has room. */
  #nextInLine<W extends Waiter>(
    kind: CallKind,
    first: ReadonlyMap<string, W>,
    rivals: ReadonlyMap<string, Waiter>,
    now: number,
  ): W | undefined {
    const ready = [...first.values()].filter((waiter) => this.#poolHasRoom(waiter, kind, now, rivals.get(waiter.pool)));
    return ready.reduce<W | undefined>(
      (next, waiter) => (next && this.#isBefore(kind, next, waiter, "between pools") ? next : waiter),
      undefined,
    );
  }

  #poolHasRoom(waiter: Waiter, kind: CallKind, now: number, rival?: Waiter): boolean {
    const { callsAtOnce } = this.#limits.pools[waiter.pool] ?? {};
    const held = this.#holding(({ pool }) => pool === waiter.pool);
    return this.#fits(callsAtOnce, held, kind, 1, rival && 1) && this.#opensAt(waiter, kind, now, rival) === now;
  }

  /** When the pool takes the call, as far as that depends on time: `now`, or the end of a wait or of a minute. Undefined: on others. */
  #opensAt({ pool: name, tokens }: Pick<Call, "pool" | "tokens">, kind: CallKind, now: number, rival?: Waiter): number | undefined {
    const { requestsPerMinute, tokensPerMinute } = this.#limits.pools[name] ?? {};
    const started = this.#started.get(name) ?? [];
    const offers = [...this.#permits.values()].filter((permit) => permit.offeredTo && permit.pool === name);
    const start = Math.max(now, this.#closedUntil, this.#providerWaits.get(name) ?? 0);
    const lastTurnOf = (kind: CallKind): number => this.#turns.get(kindName(kind, name)) ?? 0;
    const isUsersTurn = lastTurnOf("immediate") <= lastTurnOf("background");
    const ends = [...started.map((calls) => calls.at + MINUTE_MS), ...offers.map(({ expiresAt }) => expiresAt)];
    return [start, ...ends.filter((time) => time > start).toSorted((a, b) => a - b)].find((time) => {
      const requests = { immediate: 0, background: 0 };
      const used = { immediate: 0, background: 0 };
      for (const calls of started) {
        if (calls.at + MINUTE_MS <= time) continue;
        requests[calls.kind] += calls.requests;
        used[calls.kind] += calls.tokens;
      }
      for (const offer of offers) {
        if (offer.expiresAt <= time) continue;
        requests.background += 1;
        used.background += offer.tokens;
      }
      return (
        this.#fits(requestsPerMinute, requests, kind, 1, rival && 1) &&
        this.#fits(tokensPerMinute, used, kind, tokens, rival?.tokens, isUsersTurn === (kind === "immediate"))
      );
    });
  }

  /** The first in line of the other kind for the same pool. */
  #rivalOf(pool: string, kind: CallKind): Waiter | undefined {
    return this.#firstInLine()[kind === "immediate" ? "background" : "immediate"].get(pool);
  }

  /**
   * Whether `cost` more fits under `limit`, with room left for the other kind. `rivalCost` is what its first in line needs.
   * Background work never touches the users' share. Users leave it its own share while it waits, or its next call if that is more.
   * Two calls too large for that take turns, or one kind could keep the other out for good.
   */
  #fits(
    limit: number | undefined,
    used: Record<CallKind, number>,
    kind: CallKind,
    cost: number,
    rivalCost?: number,
    isItsTurn = false,
  ): boolean {
    if (limit === undefined) return true;
    const shares = sharesOf(limit, this.#limits);
    if (kind === "background" && used.background + cost > limit - shares.immediate) return false;
    const left = limit - total(used) - cost;
    if (rivalCost === undefined) return left >= 0;
    const [users, background] = kind === "immediate" ? [cost, rivalCost] : [rivalCost, cost];
    const kept = Math.max(shares.background, background);
    if (users + kept > limit) return left >= (isItsTurn ? 0 : rivalCost);
    if (kind === "immediate") return left >= Math.max(0, kept - used.background);
    return left >= (used.background + cost <= kept ? 0 : rivalCost);
  }

  #holding(which: (permit: HeldPermit) => boolean = () => true): Record<CallKind, number> {
    const held = { immediate: 0, background: 0 };
    for (const permit of this.#permits.values()) if (which(permit)) held[permit.kind] += 1;
    return held;
  }

  #line(waiter: BackgroundWaiter): void {
    const key = localeKey(waiter);
    this.#background.set(key, waiter);
    this.#joinTurns("background", waiter);
    this.#changedWaiting.add(key);
    this.#isChanged = true;
  }

  #firstInLine(): FirstInLine {
    const firstOf = <W extends Waiter>(kind: CallKind, waiting: Iterable<W>): Map<string, W> => {
      const first = new Map<string, W>();
      for (const waiter of waiting) {
        const known = first.get(waiter.pool);
        if (known === undefined || this.#isBefore(kind, waiter, known, "in a pool")) first.set(waiter.pool, waiter);
      }
      return first;
    };
    return {
      immediate: firstOf("immediate", this.#immediate),
      background: firstOf("background", this.#pausedAt === undefined ? this.#background.values() : []),
    };
  }

  /** Projects take turns, then the jobs of a project, then the locales of a job. */
  #isBefore(kind: CallKind, a: Waiter, b: Waiter, where: TurnScope): boolean {
    const others = turnNames(kind, b, where);
    for (const [index, name] of turnNames(kind, a, where).entries()) {
      const difference = (this.#turns.get(name) ?? 0) - (this.#turns.get(others[index] ?? "") ?? 0);
      if (difference !== 0) return difference < 0;
    }
    return a.turn < b.turn;
  }

  #nextTurn(now: number): number {
    this.#lastTurn = Math.max(now, this.#lastTurn + 1);
    return this.#lastTurn;
  }

  #takeTurn(kind: CallKind, waiter: Waiter, now: number): void {
    const turn = this.#nextTurn(now);
    for (const name of [kindName(kind, waiter.pool), ...allTurnNames(kind, waiter)]) this.#turns.set(name, turn);
  }

  /** Newcomers join at the end. */
  #joinTurns(kind: CallKind, waiter: Waiter): void {
    for (const name of allTurnNames(kind, waiter)) if (!this.#turns.has(name)) this.#turns.set(name, waiter.turn);
  }
}

/** Between those in line for the same pool, or between the first in line of each pool. */
type TurnScope = "in a pool" | "between pools";

/** For the turns that users and background work take in a pool. */
const kindName = (kind: CallKind, pool: string): string => JSON.stringify(["pool", kind, pool]);

/**
 * Whose turns count for a waiter, the most important first. Users' calls and background work have turns of their own. Turns in another
 * pool count only for the project as a whole: a job that is busy there would otherwise lose its turn here each time.
 */
function turnNames(kind: CallKind, { project, pool, jobId }: Waiter & { jobId?: string }, where: TurnScope): string[] {
  const inPool = [kind, project, pool];
  const names = where === "between pools" ? [[kind, project], inPool] : [inPool, ...(jobId === undefined ? [] : [["job", jobId, pool]])];
  return names.map((name) => JSON.stringify(name));
}

const allTurnNames = (kind: CallKind, waiter: Waiter): string[] => [
  ...turnNames(kind, waiter, "between pools"),
  ...turnNames(kind, waiter, "in a pool"),
];
