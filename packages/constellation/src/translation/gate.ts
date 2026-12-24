/**
 * Lets `limit` holders in at once: the lowest `rank` first, then in the order they came. `enter` resolves to the function
 * that gives the place back. Someone whose signal aborts while waiting leaves the line and never gets in.
 */
export function createGate(limit: number): (signal?: AbortSignal | undefined, rank?: number) => Promise<() => void> {
  let free = limit;
  const waiting: { rank: number; admit: () => void }[] = [];
  const leave = (): void => {
    const next = waiting.shift();
    if (next) next.admit();
    else free += 1;
  };
  return async (signal, rank = 0) => {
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
      const place = { rank, admit };
      const giveUp = (): void => {
        waiting.splice(waiting.indexOf(place), 1);
        reject(signal?.reason as Error);
      };
      signal?.addEventListener("abort", giveUp, { once: true });
      const behind = waiting.findIndex((other) => other.rank > rank);
      waiting.splice(behind < 0 ? waiting.length : behind, 0, place);
    });
    return leave;
  };
}
