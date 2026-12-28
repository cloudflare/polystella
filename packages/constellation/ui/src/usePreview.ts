import { useEffect, useMemo, useRef, useState } from "react";
import { type Question, type Reply, put } from "./preview";
import { useStore } from "./state";
import { messageOf } from "./sync";

/** Ticking several boxes asks once. */
const SETTLE_MS = 250;

export interface Preview<T> {
  /** The last answer. It can be to an earlier question, so nothing may be confirmed with it. */
  last: T | null;
  /** The answer to exactly what's asked now, or null while waiting for it. */
  current: T | null;
  /** The question is on its way. */
  waiting: boolean;
  error: string | null;
  retry: () => void;
}

/**
 * The server's preview of `body`, as JSON (null asks nothing), looked up again whenever `body` or the state changes.
 * `onError` hears of an error at once, also when a reload follows.
 */
export function usePreview<T>(body: string | null, onError?: (message: string) => void): Preview<T> {
  const { server, ask, reload } = useStore();
  const [attempt, setAttempt] = useState(0);
  const question = useMemo(
    (): Question | null => (body === null ? null : { body: JSON.parse(body) as object }),
    // A new state or attempt asks the same body again.
    [body, server, attempt],
  );
  const [reply, setReply] = useState<Reply<T> | null>(null);
  const [last, setLast] = useState<T | null>(null);
  const asked = useRef(false);
  const reloaded = useRef<{ body: string | null }>({ body: null });
  const heard = useRef(onError);
  heard.current = onError;

  useEffect(() => {
    if (!question) return;
    const delay = asked.current ? SETTLE_MS : 0;
    asked.current = true;
    const askServer = (q: object, signal: AbortSignal) =>
      ask<T>("/api/preview", q, signal).catch((e: unknown) => {
        if (!signal.aborted) heard.current?.(messageOf(e));
        throw e;
      });
    return put<T>(question, { delay, ask: askServer, state: server, reload, reloaded: reloaded.current }, (r) => {
      if ("answer" in r) setLast(r.answer);
      setReply(r);
    });
  }, [question, server, ask, reload]);

  const now = reply?.question === question ? reply : null;
  return {
    last,
    current: now && "answer" in now ? now.answer : null,
    waiting: question !== null && !now,
    error: now && "error" in now ? messageOf(now.error) : null,
    retry: () => setAttempt((n) => n + 1),
  };
}
