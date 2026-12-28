import { type Entity, entityRef, entityScope, recordChange, toEntities } from "../../src/index.js";
import type { ConstellationState } from "../../src/server/index.js";

/** An entity to save, or a ref to delete. */
export type DraftItem = { after: Entity } | { ref: string; after: null };

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function errorMessage(response: Response): Promise<string> {
  const body: unknown = await response.json().catch(() => null);
  return typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
    ? body.error
    : `${response.status} ${response.statusText}`;
}

/** The version of a draft whose save has no answer yet. The server never gives it. */
export const UNSAVED = "unsaved";

/** The same merge the server does, so the screen shows edits before the server answers. */
function withLocalEdits(state: ConstellationState, items: DraftItem[]): ConstellationState {
  if (items.length === 0) return state;
  const published = new Map(toEntities(state.workspace).map((e) => [entityRef(e), e]));
  const at = new Date().toISOString();
  let drafts = state.drafts;
  for (const item of items) {
    const ref = "ref" in item ? item.ref : entityRef(item.after);
    const before = published.get(ref) ?? null;
    const subject = item.after ?? before ?? drafts.find((d) => d.ref === ref)?.after;
    if (!subject) continue;
    const change = {
      id: crypto.randomUUID(),
      ref,
      scope: entityScope(subject),
      before,
      after: item.after,
      by: state.me.email,
      at,
      version: UNSAVED,
    };
    drafts = recordChange(drafts, change);
  }
  return { ...state, drafts };
}

export interface SyncOptions {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** Gets the state to draw: the server's latest answer with edits still on their way on top. */
  show: (state: ConstellationState) => void;
  /** `status` is set when loading the state got an HTTP error, such as 401 before signing in. */
  fail: (message: string, status?: number) => void;
}

export interface Sync {
  /** Fetches the state. Calls made while one is still waiting in line share it. `quiet` keeps errors off screen. */
  load: (quiet?: boolean) => Promise<boolean>;
  /**
   * POSTs to a route that answers with the full state. `items` show right away and roll back if the write fails, whose
   * error goes to `failed` when given.
   */
  write: <T extends ConstellationState>(
    path: string,
    body: object,
    items?: DraftItem[],
    failed?: (message: string) => void,
  ) => Promise<T | null>;
  /** POSTs to a route that answers with something else, then reloads the state. */
  send: <T>(path: string, body: object) => Promise<T | null>;
  /** Like `send`, for something slow that changes no edit: nothing waits for it, and it throws its error instead of showing it. */
  aside: <T>(path: string, body: object) => Promise<T>;
  /** GETs something the state leaves out. Nothing waits for it, and it throws its error, after which the state reloads. */
  read: <T>(path: string) => Promise<T>;
  /** True while a write hasn't been answered; closing the page now would drop it. */
  pending: () => boolean;
}

// A request that never answers would hold every later edit in line, shown as saved but never sent.
const REQUEST_TIMEOUT_MS = 60_000;

/** Runs requests one at a time, in the order they were made, so an older answer never replaces a newer one. */
export function createSync({ fetch, show, fail }: SyncOptions): Sync {
  let queue: Promise<unknown> = Promise.resolve();
  let confirmed: ConstellationState | null = null;
  let onTheirWay: DraftItem[][] = [];
  let issued = 0;
  let applied = 0;
  let waitingLoad: Promise<boolean> | null = null;

  async function call<T>(path: string, body?: object): Promise<T> {
    const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const init: RequestInit =
      body === undefined
        ? { signal }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal };
    const response = await fetch(path, init);
    if (!response.ok) throw new HttpError(await errorMessage(response), response.status);
    return (await response.json()) as T;
  }

  function inLine<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  }

  const draw = () => {
    if (confirmed) show(withLocalEdits(confirmed, onTheirWay.flat()));
  };

  const accept = (seq: number, state: ConstellationState) => {
    if (seq < applied) return;
    applied = seq;
    confirmed = state;
  };

  function load(quiet = false): Promise<boolean> {
    if (waitingLoad) return waitingLoad;
    const seq = ++issued;
    const result = inLine(async () => {
      waitingLoad = null;
      accept(seq, await call<ConstellationState>("/api/state"));
      draw();
      return true;
    }).catch((e: unknown) => {
      if (!quiet) fail(messageOf(e), e instanceof HttpError ? e.status : undefined);
      return false;
    });
    waitingLoad = result;
    return result;
  }

  async function write<T extends ConstellationState>(
    path: string,
    body: object,
    items: DraftItem[] = [],
    failed: (message: string) => void = fail,
  ): Promise<T | null> {
    const batch = [...items];
    onTheirWay.push(batch);
    if (batch.length > 0) draw();
    const seq = ++issued;
    try {
      const answer = await inLine(() => call<T>(path, body));
      accept(seq, answer);
      return answer;
    } catch (e) {
      failed(messageOf(e));
      // The reload's own error would hide the reason this write failed.
      void load(true);
      return null;
    } finally {
      onTheirWay = onTheirWay.filter((b) => b !== batch);
      draw();
    }
  }

  async function send<T>(path: string, body: object): Promise<T | null> {
    try {
      return await inLine(() => call<T>(path, body));
    } catch (e) {
      fail(messageOf(e));
      return null;
    } finally {
      void load(true);
    }
  }

  // The reload waits in line, so it can't replace an edit saved meanwhile with an older state.
  const aside = <T>(path: string, body: object): Promise<T> => call<T>(path, body).finally(() => void load(true));

  const read = <T>(path: string): Promise<T> =>
    call<T>(path).catch((e: unknown) => {
      void load(true);
      throw e;
    });

  return { load, write, send, aside, read, pending: () => onTheirWay.length > 0 };
}
