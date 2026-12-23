/** The provider took longer than the per-request time budget. Retriable: the next attempt may be faster. */
export class ProviderTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`[polystella] the model did not answer within ${timeoutMs / 1000} s`);
    this.name = "ProviderTimeoutError";
  }
}

/**
 * Runs `request` with a signal that also aborts after `timeoutMs`, and stops waiting then even when the
 * request ignores its signal (the Workers AI binding takes none), so the upstream call may keep running.
 */
export async function withRequestTimeout<T>(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  request: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (timeoutMs === undefined) return request(signal);
  signal?.throwIfAborted();
  // Node fires a longer timer at once, so it is capped as the stream deadlines are.
  const timeout = AbortSignal.timeout(Math.min(timeoutMs, 2_147_483_647));
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  try {
    return await untilAborted(combined, () => request(combined));
  } catch (error) {
    if (timeout.aborted && signal?.aborted !== true) throw new ProviderTimeoutError(timeoutMs);
    throw error;
  }
}

/** Waits for `request`, but only until `signal` aborts, then throws its reason. What the request does later is ignored. */
export async function untilAborted<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let stopWaiting: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    stopWaiting = () => reject(signal.reason);
    signal.addEventListener("abort", stopWaiting, { once: true });
  });
  try {
    return await Promise.race([request(), aborted]);
  } finally {
    if (stopWaiting !== undefined) signal.removeEventListener("abort", stopWaiting);
  }
}
