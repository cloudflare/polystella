import type { SnapshotStore } from "../server/ports.js";
import type { SqlDatabase } from "../server/sql.js";
import { untilAborted } from "./calls.js";
import { TranslationRequestError } from "./request.js";

/** Starts a step and waits for it. Once setup is over it starts nothing, and a step that still runs is no longer waited for. */
export type Wait = <T>(step: () => Promise<T>) => Promise<T>;

/** Storage whose every read and write goes through `wait`. What has to go on after setup needs the real one. */
export interface Setup {
  db: SqlDatabase;
  snapshots: SnapshotStore;
  wait: Wait;
}

/**
 * Runs `work`, which is all a request does before its first paid call, until `stopAt` or until its caller leaves. Then it throws
 * at once. A step can't be stopped, D1 has no way to, so it may still finish, but nothing goes on with what it brings.
 *
 * `work` takes its storage from here, and `wait` for anything else that can hang. It is waited for the same way itself, so the
 * answer is on time even after a step that didn't, and whatever error `work` makes of the end.
 */
export async function setUp<T>(
  { db, snapshots }: Pick<Setup, "db" | "snapshots">,
  stopAt: number,
  caller: AbortSignal,
  work: (setup: Setup) => Promise<T>,
): Promise<T> {
  const over = new AbortController();
  const end = (code: "DEADLINE_EXCEEDED" | "CANCELLED", message: string): void => over.abort(new TranslationRequestError(code, message));
  const timeIsUp = (): void =>
    end("DEADLINE_EXCEEDED", "Time ran out before the translation started, and nothing was sent to a model. Try again later");
  const callerLeft = (): void => end("CANCELLED", "The caller cancelled the request");
  const timer = setTimeout(timeIsUp, Math.max(0, stopAt - Date.now()));
  caller.addEventListener("abort", callerLeft, { once: true });
  if (caller.aborted) callerLeft();

  const wait: Wait = async (step) => {
    // Busy code can hold up the timer.
    if (Date.now() >= stopAt) timeIsUp();
    over.signal.throwIfAborted();
    return untilAborted(step(), over.signal);
  };
  const setup: Setup = {
    db: {
      all: (sql, params) => wait(() => db.all(sql, params)),
      batch: (statements) => wait(() => db.batch(statements)),
    },
    snapshots: {
      get: (key) => wait(() => snapshots.get(key)),
      put: (key, body) => wait(() => snapshots.put(key, body)),
    },
    wait,
  };
  try {
    return await wait(() => work(setup));
  } finally {
    clearTimeout(timer);
    caller.removeEventListener("abort", callerLeft);
  }
}
