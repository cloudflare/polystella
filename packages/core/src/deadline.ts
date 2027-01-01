import { untilAborted } from "./providers/timeout.js";
import type { Translator } from "./translator.js";

/** The longest delay a timer can hold; a longer one fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

/** Time ran out for the whole Core call, unlike `ProviderTimeoutError`, which is about one request and is retried. */
export class DeadlineExceededError extends Error {
  constructor() {
    super("[polystella] the deadline passed before the translation was finished");
    this.name = "DeadlineExceededError";
  }
}

export function isDeadlineExceededError(error: unknown): error is DeadlineExceededError {
  return error instanceof DeadlineExceededError;
}

/** One Core call's deadline. */
export interface Deadline {
  /**
   * For provider requests and retry waits, never the host's validator: aborts with the caller's reason on cancellation,
   * or a `DeadlineExceededError` when time is up.
   */
  readonly signal: AbortSignal;
  /** This call's own error, since a translator or validator that uses Core can throw another call's. */
  readonly error: DeadlineExceededError;
  passed(): boolean;
  throwIfPassed(): void;
  /** `translator`, except that waiting for it ends when `signal` aborts, even when it ignores its own signal. */
  guard(translator: Translator): Translator;
}

/**
 * Runs `run` with a deadline at `at`, in epoch milliseconds, or with none, and leaves no timer or listener behind. It
 * doesn't pass while `replaying`: saved answers cost nothing, and what they finished must be kept.
 */
export async function withDeadline<T>(
  at: number | undefined,
  cancellation: AbortSignal | undefined,
  run: (deadline: Deadline | undefined) => Promise<T>,
  replaying: () => boolean = () => false,
): Promise<T> {
  if (at === undefined) return run(undefined);
  if (!Number.isFinite(at)) throw new Error(`[polystella] deadline must be a time in epoch milliseconds, got ${String(at)}`);
  const controller = new AbortController();
  const { signal } = controller;
  const error = new DeadlineExceededError();
  const expire = (): void => {
    if (!replaying()) controller.abort(error);
  };
  const onCancel = (): void => controller.abort(cancellation?.reason);
  // Synchronous work can hold the timer back, so the clock is read too. Aborting keeps retries from outliving it.
  const passed = (): boolean => {
    if (Date.now() >= at) expire();
    return signal.reason === error;
  };
  const deadline: Deadline = {
    signal,
    error,
    passed,
    throwIfPassed: () => {
      if (passed()) throw error;
    },
    guard: (translator) => ({
      modelId: translator.modelId,
      translate: (...request) => untilAborted(signal, () => translator.translate(...request)),
    }),
  };

  if (cancellation?.aborted === true) onCancel();
  cancellation?.addEventListener("abort", onCancel, { once: true });
  const timer = passed() ? undefined : setTimeout(expire, Math.min(Math.max(at - Date.now(), 0), MAX_TIMER_MS));
  try {
    const result = await run(deadline);
    // When both happened, the caller's cancellation wins.
    if (signal.reason === error) cancellation?.throwIfAborted();
    return result;
  } catch (failure) {
    if (signal.reason === error) cancellation?.throwIfAborted();
    throw failure;
  } finally {
    clearTimeout(timer);
    cancellation?.removeEventListener("abort", onCancel);
  }
}
