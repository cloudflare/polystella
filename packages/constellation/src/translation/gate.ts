/**
 * Lets `limit` holders in at once, in the order they came. `enter` resolves to the function that gives the place back.
 * Someone whose signal aborts while waiting leaves the line and never gets in.
 */
export function createGate(limit: number): (signal?: AbortSignal | undefined) => Promise<() => void> {
  let free = limit;
  const waiting: (() => void)[] = [];
  const leave = (): void => {
    const next = waiting.shift();
    if (next) next();
    else free += 1;
  };
  return async (signal) => {
    signal?.throwIfAborted();
    if (free > 0) {
      free -= 1;
      return leave;
    }
    await new Promise<void>((resolve, reject) => {
      const admit = (): void => {
        signal?.removeEventListener("abort", giveUp);
        resolve();
      };
      const giveUp = (): void => {
        waiting.splice(waiting.indexOf(admit), 1);
        reject(signal?.reason as Error);
      };
      signal?.addEventListener("abort", giveUp, { once: true });
      waiting.push(admit);
    });
    return leave;
  };
}
