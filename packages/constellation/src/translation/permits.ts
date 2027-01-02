import { ModelUnavailableError, type ProviderErrorInfo } from "@cloudflare/polystella-core";
import {
  type CallReport,
  type Capacity,
  type CapacityAnswer,
  type CheckedLimits,
  type ImmediateCall,
  type NoPermitReason,
  type Permit,
  checkLimits,
} from "../capacity/capacity.js";
import { errorDetail } from "../server/request-log.js";
import { type Prompt, callTokensOf, untilAborted } from "./calls.js";
import type { Leave } from "./gate.js";
import { NO_CALL_COULD_START, NO_SLOT, TOO_LARGE_FOR_A_MINUTE } from "./outcomes.js";
import { TranslationRequestError } from "./request.js";

/** The part of its whole time a request may wait for its first slot, and for models that have another one after them. */
const WAIT_SHARE = 0.2;
/** The end of every wait is for the answer: nobody asks for a slot that comes later. Without an answer the coordinator can't be reached. */
const ANSWER_MS = 500;
/** For how many answers a wait keeps that time at most, when other models can still be asked in it. */
const MOST_ANSWERS = 5;
/**
 * The longest wait to ask for at once. Nothing takes an ask back, and a Worker is stopped 30 s after its caller left: a slot that
 * came later could never be given back.
 */
const LONGEST_ASK_MS = 25_000;
/** When to try again, if the coordinator can't say. */
const RETRY_AFTER_MS = 5_000;
const RELEASE_TRIES = 3;

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await untilAborted(new Promise<void>((resume) => (timer = setTimeout(resume, ms))), signal);
  } finally {
    clearTimeout(timer);
  }
}

/** No slot for a call in time, so it wasn't sent. */
export class NoSlotError extends Error {
  /** The only part of an error that Core passes on with a text's outcome. */
  readonly providerError: ProviderErrorInfo;
  constructor(
    modelId: string,
    readonly reason: NoPermitReason | "unreachable",
    /** What the coordinator failed with, when it did. */
    readonly failure?: unknown,
  ) {
    // With this cause, Core moves on to the next model at once, if there is one.
    super(`No slot for a call to ${modelId}: ${reason}`, { cause: new ModelUnavailableError(modelId) });
    this.name = "NoSlotError";
    this.providerError = { kind: "busy", code: reason === "too-large" ? TOO_LARGE_FOR_A_MINUTE : NO_SLOT };
  }
}

export interface HeldPermit {
  /** For right before the call is sent. The call has to end when the signal aborts. Throws a `NoSlotError` when the permit is over. */
  start(): AbortSignal;
  /** Gives the slot back, and goes on without waiting for that. */
  giveBack(last?: CallReport): void;
}

/** How the calls of one locale to one model get their permits. Each method throws a `NoSlotError` when a call can't have one. */
export interface ModelPermits {
  /** The request's first permit, with its place at the gate, if this is the call it waits for. */
  takeFirst(prompt: Prompt): { permit: HeldPermit; leave: Leave } | undefined;
  /** Throws when asking would get a certain no. */
  check(prompt: Prompt): void;
  ask(prompt: Prompt, signal: AbortSignal | undefined): Promise<HeldPermit>;
}

/** A call that got no slot, with the model ids of its chain. */
export interface TurnedAway {
  models: string[];
  tokens: number;
}

/** The calls one locale will make, as far as that is known before the first. */
export interface PlannedCalls {
  locale: string;
  /** The model ids of its chain. */
  chain: string[];
  /** Those of them that a call can go to. */
  models: string[];
  callTokens: number[];
}

export type Permits = ReturnType<typeof createPermits>;

/** One save that fails turns away everybody who waits, and the next one mostly works. */
const askTwice = <T>(ask: () => Promise<T>, waiting?: AbortSignal): Promise<T> =>
  ask().catch((error: unknown) => {
    if (waiting?.aborted) throw error;
    return ask();
  });

/** The limits the coordinator runs with. For before they are needed: a failure is only for whoever waits for the answer. */
export function askForLimits(capacity: Capacity): Promise<CheckedLimits> {
  const asked = askTwice(async () => checkLimits((await capacity.status()).limits));
  asked.catch(() => undefined);
  return asked;
}

/** One request's permits from the installation's coordinator, one for each call to a model. */
export function createPermits(
  { capacity, limits, keepRunning }: { capacity: Capacity; limits: Promise<CheckedLimits>; keepRunning: (work: Promise<unknown>) => void },
  { project, timeMs, lastCallAt, stopAt }: { project: string; timeMs: number; lastCallAt: number; stopAt: number },
) {
  /** The last no for each model and size of call. It holds for calls of as many `tokens` or more, until one that large gets a yes. */
  let refusals: { modelId: string; tokens: number; saidAt: number; opensAt: number | undefined; error: NoSlotError }[] = [];
  /** The smallest call that is more than a model takes in one minute. */
  const tooLarge = new Map<string, { tokens: number; error: NoSlotError }>();
  /** What is left of `WAIT_SHARE`, as of `countedAt`. It runs down while anybody waits, so waits at the same time count once. */
  let budgetMs = timeMs * WAIT_SHARE;
  let countedAt = 0;
  let waiters = 0;
  /** The first permit, until a call takes it. Of the chain's first `passed` models, each has sent one call on to its model. */
  let first: { locale: string; modelId: string; tokens: number; permit: HeldPermit; leave: Leave; passed: number } | undefined;
  /** True once the wait for the first permit was in vain. Then no call asks any more. */
  let isTurnedAway = false;

  function budgetEndsAt(): number {
    const now = Date.now();
    if (waiters > 0) budgetMs -= now - countedAt;
    countedAt = now;
    return Math.min(now + Math.max(0, budgetMs), lastCallAt);
  }

  /**
   * Until when to ask in a wait that is over at `end` and may need `answers`, this one included. From then on, one more ask gets a slot
   * right then or none. Beyond the first answer, it keeps at most half of `waitMs`, the wait that they share.
   */
  function lastAskAt(end: number, answers = 1, waitMs = Infinity): number {
    return end - Math.max(ANSWER_MS, Math.min(Math.min(answers, MOST_ANSWERS) * ANSWER_MS, waitMs / 2));
  }

  async function onBudget<T>(wait: () => Promise<T>): Promise<T> {
    budgetEndsAt();
    waiters += 1;
    try {
      return await wait();
    } finally {
      budgetEndsAt();
      waiters -= 1;
    }
  }

  const tooLargeFor = (modelId: string, tokens: number): NoSlotError | undefined => {
    const known = tooLarge.get(modelId);
    return known && tokens >= known.tokens ? known.error : undefined;
  };

  /** The models of a chain that a call may go to. Its size never sends it on to the next one, so they end where it is too large. */
  function modelsFor(models: string[], tokens: number): string[] {
    const end = models.findIndex((modelId) => tooLargeFor(modelId, tokens));
    return end === -1 ? models : models.slice(0, end);
  }

  const refusalsOf = (modelId: string, tokens: number) => refusals.filter((no) => no.modelId === modelId && no.tokens <= tokens);

  /** The no that is certain for a call that asks until `until`. */
  function certainNo(modelId: string, tokens: number, until: number): NoSlotError | undefined {
    // Without an answer it isn't about the model, so then no other one is asked either.
    const unanswered = refusals.filter((no) => no.error.reason === "unreachable" && no.modelId !== modelId);
    // A no from the last half second of the request counts for all that wait, or every batch that is left would ask once more.
    const no = [...refusalsOf(modelId, tokens), ...unanswered].find(({ saidAt, opensAt }) =>
      opensAt === undefined ? saidAt >= lastAskAt(lastCallAt) : opensAt > Math.max(Date.now(), until),
    );
    return tooLargeFor(modelId, tokens) ?? no?.error;
  }

  /** How long until the model may take the call, as far as anybody said. */
  function opensInMs(modelId: string, tokens: number): number {
    const now = Date.now();
    const waits = refusalsOf(modelId, tokens).map(({ opensAt }) => (opensAt === undefined ? RETRY_AFTER_MS : opensAt - now));
    return waits.length === 0 ? RETRY_AFTER_MS : Math.max(...waits);
  }

  function refused(modelId: string, tokens: number, reason: NoSlotError["reason"], retryAfterMs?: number, failure?: unknown): NoSlotError {
    const error = new NoSlotError(modelId, reason, failure);
    const saidAt = Date.now();
    if (reason === "too-large") {
      if (!tooLargeFor(modelId, tokens)) tooLarge.set(modelId, { tokens, error });
      return error;
    }
    // Without a time, it isn't about the size.
    const no =
      retryAfterMs === undefined
        ? { modelId, tokens: 0, saidAt, opensAt: undefined, error }
        : { modelId, tokens, saidAt, opensAt: saidAt + retryAfterMs, error };
    refusals = [...refusals.filter((old) => old.modelId !== modelId || old.tokens !== no.tokens), no];
    return error;
  }

  async function release(permit: Permit, last?: CallReport): Promise<void> {
    for (let tries = 1; ; tries += 1) {
      try {
        await capacity.release(permit, last);
        return;
      } catch (error) {
        if (tries === RELEASE_TRIES) {
          const end = new Date(permit.expiresAt).toISOString();
          console.error(`Couldn't give back a slot for calls to a model, so it stays taken until ${end}: ${errorDetail(error)}`);
          return;
        }
        await new Promise((resume) => setTimeout(resume, tries * 1_000));
      }
    }
  }

  /** Asks until `until`, in parts. Asks no further once `waiting` aborts. */
  async function askUntil(until: number, call: Omit<ImmediateCall, "waitMs">, waiting: AbortSignal): Promise<CapacityAnswer> {
    for (;;) {
      const askedAt = Date.now();
      const waitMs = Math.min(Math.max(0, until - askedAt), LONGEST_ASK_MS);
      const answer = await capacity.acquireImmediate({ ...call, waitMs });
      if (answer.granted || waiting.aborted || askedAt + waitMs >= until) return answer;
      const { retryAfterMs } = answer;
      // Turned away for good, or this part's wait is over.
      if (retryAfterMs === undefined && Date.now() < askedAt + waitMs - ANSWER_MS) return answer;
      const opensAt = Date.now() + (retryAfterMs ?? 0);
      if (opensAt > until) return answer;
      await pause(opensAt - LONGEST_ASK_MS - Date.now(), waiting);
    }
  }

  /** Aborts at `end`, when the coordinator was silent that long, or with the request. */
  function silentUntil(end: number, signal: AbortSignal | undefined): { waiting: AbortSignal; stop: () => void } {
    const silent = new AbortController();
    const timer = setTimeout(() => silent.abort(new Error("The capacity coordinator didn't answer in time")), end - Date.now());
    return { waiting: AbortSignal.any(signal ? [signal, silent.signal] : [silent.signal]), stop: () => clearTimeout(timer) };
  }

  /** Asks until `until`, and waits for the answer until `end`. */
  async function acquire(
    modelId: string,
    tokens: number,
    { until, end }: { until: number; end: number },
    signal: AbortSignal | undefined,
  ): Promise<HeldPermit> {
    const { promise: isOver, resolve: over } = Promise.withResolvers<void>();
    // From here on, because a Worker whose caller left is stopped as soon as nothing is kept running.
    keepRunning(isOver);
    const { waiting, stop } = silentUntil(end, signal);
    const asked = askTwice(() => askUntil(until, { model: modelId, project, tokens }, waiting), waiting);
    let answer: CapacityAnswer;
    try {
      answer = await untilAborted(asked, waiting);
    } catch (error) {
      // Nobody waits for it any more, but it can still be a permit.
      void asked
        .then(
          (late) => (late.granted ? release(late.permit) : undefined),
          () => undefined,
        )
        .then(over);
      signal?.throwIfAborted();
      throw refused(modelId, tokens, "unreachable", undefined, error);
    } finally {
      stop();
    }
    if (!answer.granted) {
      over();
      throw refused(modelId, tokens, answer.reason, answer.retryAfterMs);
    }
    refusals = refusals.filter((no) => no.modelId !== modelId || no.tokens > tokens);
    const { permit } = answer;
    let ending: ReturnType<typeof setTimeout> | undefined;
    return {
      start() {
        const lastsMs = permit.expiresAt - Date.now();
        // Its slot can be someone else's already.
        if (lastsMs <= 0) throw refused(modelId, tokens, "ended");
        const end = new AbortController();
        const outlived = Object.assign(new Error("The call took longer than its permit lasts"), { name: "ProviderTimeoutError" });
        // Only a request with a very long time limit gets that far.
        if (permit.expiresAt < stopAt) ending = setTimeout(() => end.abort(outlived), lastsMs);
        return end.signal;
      },
      giveBack(last) {
        clearTimeout(ending);
        void release(permit, last).then(over);
      },
    };
  }

  /** When each of `calls` may get a slot from one of its models. */
  function retryAfterSeconds(calls: TurnedAway[]): number {
    const waits = calls.flatMap(({ models, tokens }) => {
      const able = modelsFor(models, tokens);
      return able.length === 0 ? [] : [Math.min(...able.map((modelId) => opensInMs(modelId, tokens)))];
    });
    return Math.max(1, Math.ceil(Math.max(...(waits.length === 0 ? [RETRY_AFTER_MS] : waits)) / 1_000));
  }

  /**
   * Refuses the request when the limits the coordinator runs with are wrong for any model of its chains, before a call to another one
   * is paid for. Throws whatever the coordinator failed with, and at `end` when it hasn't answered.
   */
  async function refuseWrongLimits(planned: PlannedCalls[], end: number, signal: AbortSignal): Promise<void> {
    const { waiting, stop } = silentUntil(end, signal);
    const { problemWith } = await untilAborted(limits, waiting).finally(stop);
    for (const { locale, chain } of planned)
      for (const modelId of chain) {
        const problem = problemWith(modelId);
        if (problem !== undefined)
          throw new TranslationRequestError(
            "MODEL_SETTINGS_INVALID",
            `The model settings for ${locale} don't work, so nothing was translated`,
            {
              cause: new Error(`Shared capacity: ${problem}`),
            },
          );
      }
  }

  /**
   * Waits for the first permit, once for the whole request: it goes to the first call, by locale and then by model, that can start in
   * time. Resolves to the request's refusal when none can. Does nothing when there is no call to make, or no time left for one.
   */
  async function waitForFirst(
    planned: PlannedCalls[],
    enter: () => Promise<Leave>,
    signal: AbortSignal,
  ): Promise<TranslationRequestError | undefined> {
    const calls = planned.flatMap(({ locale, models, callTokens }) => callTokens.map((tokens) => ({ locale, models, tokens })));
    if (calls.length === 0 || Date.now() >= lastCallAt) return undefined;
    // One end for the limits and the permit, however slowly the coordinator answers.
    const end = budgetEndsAt();
    // In this wait a model's no is its last word for calls of that size: it has had all the time that it gets.
    const noFrom = (modelId: string, tokens: number): NoSlotError | undefined =>
      tooLargeFor(modelId, tokens) ?? refusalsOf(modelId, tokens)[0]?.error;
    const modelsToAsk = (): Set<string> =>
      new Set(calls.flatMap(({ models, tokens }) => modelsFor(models, tokens).filter((modelId) => !noFrom(modelId, tokens))));
    let failure: unknown;
    const isReachable = await refuseWrongLimits(planned, end, signal).then(
      () => true,
      (error: unknown) => {
        if (error instanceof TranslationRequestError) throw error;
        signal.throwIfAborted();
        failure = error;
        return false;
      },
    );
    const waitMs = end - Date.now();
    search: for (const { locale, models, tokens } of isReachable ? calls : [])
      for (const modelId of models) {
        try {
          const no = noFrom(modelId, tokens);
          if (no) throw no;
          const permit = await acquire(modelId, tokens, { until: lastAskAt(end, modelsToAsk().size, waitMs), end }, signal);
          first = { locale, modelId, tokens, permit, leave: await enter(), passed: 0 };
          return undefined;
        } catch (error) {
          if (!(error instanceof NoSlotError)) throw error;
          failure = error.failure;
          if (error.reason === "unreachable") break search;
          if (error.reason === "too-large") break;
        }
      }
    isTurnedAway = true;
    if (isReachable && refusals.length === 0)
      return new TranslationRequestError(
        "REQUEST_TOO_LARGE",
        "Each call this request needs has more tokens than the installation may send to a model in one minute. Send shorter texts, or " +
          "shorten what is sent beside them",
      );
    return new TranslationRequestError("CAPACITY_UNAVAILABLE", NO_CALL_COULD_START, {
      retryAfterSeconds: retryAfterSeconds(calls),
      cause: failure,
    });
  }

  /** For the model at `index` of a locale's chain, `models`. */
  function forModel(locale: string, models: string[], index: number): ModelPermits {
    const modelId = models[index] as string;
    const hasFallback = (tokens: number): boolean => index < modelsFor(models, tokens).length - 1;
    const waitFor = (tokens: number): { until: number; end: number } => {
      if (!hasFallback(tokens)) return { until: lastAskAt(lastCallAt), end: lastCallAt };
      const end = budgetEndsAt();
      // The last model isn't on the budget.
      const next = modelsFor(models, tokens).slice(index + 1, -1);
      const answers = 1 + next.filter((id) => !certainNo(id, tokens, lastAskAt(end))).length;
      // What an earlier model left when it waited in vain is what it kept for these.
      const lastNos = models.slice(0, index).flatMap((id) => refusalsOf(id, tokens).slice(-1));
      const isKept = lastNos.some(({ opensAt }) => opensAt === undefined);
      return { until: lastAskAt(end, answers, isKept ? Infinity : end - Date.now()), end };
    };
    const check = (prompt: Prompt): void => {
      const tokens = callTokensOf(prompt);
      const tooLarge = models.slice(0, index + 1).flatMap((id) => tooLargeFor(id, tokens) ?? []);
      if (tooLarge[0]) throw tooLarge[0];
      const { until } = waitFor(tokens);
      if (isTurnedAway || (hasFallback(tokens) && budgetMs <= 0)) throw new NoSlotError(modelId, "busy");
      const no = certainNo(modelId, tokens, until);
      if (no) throw no;
    };
    return {
      check,
      takeFirst(prompt) {
        if (first?.locale !== locale || callTokensOf(prompt) > first.tokens || index < first.passed) {
          check(prompt);
          return undefined;
        }
        // The permit is for a later model of the chain, because this one had no slot. One call goes there for it.
        if (first.modelId !== modelId) {
          first.passed = index + 1;
          throw new NoSlotError(modelId, "busy");
        }
        const mine = first;
        first = undefined;
        return mine;
      },
      async ask(prompt, signal) {
        const tokens = callTokensOf(prompt);
        const wait = waitFor(tokens);
        const take = (): Promise<HeldPermit> => acquire(modelId, tokens, wait, signal);
        if (!hasFallback(tokens)) return take();
        if (wait.until > Date.now()) return onBudget(take);
        try {
          return await take();
        } catch (error) {
          // An answer at once is no wait, however many there are. Silence is, and it lasts for all that is left.
          if (error instanceof NoSlotError && error.reason === "unreachable") budgetMs = 0;
          throw error;
        }
      },
    };
  }

  return {
    waitForFirst: (...first: Parameters<typeof waitForFirst>) => onBudget(() => waitForFirst(...first)),
    forModel,
    retryAfterSeconds,
    /** Gives the first permit back when no call took it. */
    end(): void {
      first?.permit.giveBack();
      first = undefined;
    },
  };
}
