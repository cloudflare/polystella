/** How long nobody gets in after a rate limit: twice as long each time, up to the longest, until a reply comes. */
const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 8_000;

/** Gives a place back, and says what the provider's answer means for the others. */
export type Leave = (outcome?: "answered" | "rate limited" | undefined) => void;

/**
 * Lets `limit` holders in at once: the lowest `rank` at that moment first, then in the order they came. `enter` resolves to
 * the function that gives the place back. Someone whose signal aborts while waiting leaves the line and never gets in.
 * After a rate limit everyone waits, but never past `lastCallAt`.
 */
export function createGate(
  limit: number,
  lastCallAt = Infinity,
): (signal?: AbortSignal | undefined, rank?: () => number) => Promise<Leave> {
  let free = limit;
  let opensAt = 0;
  let closings = 0;
  let nextWait = FIRST_WAIT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting: { rank: () => number; admit: () => void }[] = [];
  const admitNext = (): void => {
    // Only runs while someone waits, so nothing stays behind when the request ends.
    clearTimeout(timer);
    const closedFor = opensAt - Date.now();
    if (closedFor > 0 && waiting.length > 0) timer = setTimeout(admitNext, closedFor);
    while (closedFor <= 0 && free > 0 && waiting.length > 0) {
      const ranks = waiting.map(({ rank }) => rank());
      const [next] = waiting.splice(ranks.indexOf(Math.min(...ranks)), 1);
      free -= 1;
      next?.admit();
    }
  };
  return async (signal, rank = () => 0) => {
    signal?.throwIfAborted();
    let closingsBefore = 0;
    await new Promise<void>((resolve, reject) => {
      const admit = (): void => {
        closingsBefore = closings;
        signal?.removeEventListener("abort", giveUp);
        resolve();
      };
      const place = { rank, admit };
      const giveUp = (): void => {
        waiting.splice(waiting.indexOf(place), 1);
        admitNext();
        reject(signal?.reason as Error);
      };
      signal?.addEventListener("abort", giveUp, { once: true });
      waiting.push(place);
      admitNext();
    });
    return (outcome) => {
      // Calls that were out together meet the same limit, so only the first of them makes the others wait, and a good reply
      // to one of them doesn't mean that the limit is over.
      const isCurrent = closings === closingsBefore;
      if (outcome === "answered" && isCurrent) nextWait = FIRST_WAIT_MS;
      if (outcome === "rate limited" && isCurrent) {
        closings += 1;
        opensAt = Math.min(Date.now() + Math.round(nextWait * (1 + Math.random() / 4)), lastCallAt);
        nextWait = Math.min(2 * nextWait, LONGEST_WAIT_MS);
      }
      free += 1;
      admitNext();
    };
  };
}
