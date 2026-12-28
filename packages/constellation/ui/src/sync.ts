import { type Entity, applyChanges, entityRef, entityScope, recordChange, toEntities } from "../../src/index.js";
import type { EntriesNow } from "../../src/server/handler.js";
import type { ConstellationState } from "../../src/server/index.js";

/** An entity to save, or a ref to delete. `base` is the text a form opened with; without it, the text on screen now. */
export type DraftItem = ({ after: Entity } | { ref: string; after: null }) & { base?: Entity | null | undefined };

/** An item with the text its person saw, which the server compares with what it has. */
export interface SeenItem {
  ref: string;
  after: Entity | null;
  base: Entity | null;
}

const sameText = (a: Entity | null, b: Entity | null): boolean => JSON.stringify(a) === JSON.stringify(b);

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** What the entries of a refused save say now, when someone else changed them. */
    readonly now?: EntriesNow | undefined,
    /** Tells apart refusals the app answers differently, such as `PUBLISHED_SINCE`. */
    readonly code?: string | undefined,
  ) {
    super(message);
  }
}

async function errorOf(response: Response): Promise<HttpError> {
  const body = (await response.json().catch(() => null)) as Partial<EntriesNow & { error: unknown; code: unknown }> | null;
  const message = typeof body?.error === "string" ? body.error : `${response.status} ${response.statusText}`;
  const now = body?.drafts && body.gone ? { drafts: body.drafts, gone: body.gone } : undefined;
  return new HttpError(message, response.status, now, typeof body?.code === "string" ? body.code : undefined);
}

export const errorMessage = async (response: Response): Promise<string> => (await errorOf(response)).message;

/** The version of a draft whose save has no answer yet. The server never gives it. */
export const UNSAVED = "unsaved";

/** The same merge the server does, so the screen shows edits before the server answers. */
function withLocalEdits(state: ConstellationState, items: SeenItem[]): ConstellationState {
  if (items.length === 0) return state;
  const published = new Map(toEntities(state.workspace).map((e) => [entityRef(e), e]));
  const at = new Date().toISOString();
  let drafts = state.drafts;
  for (const { ref, after } of items) {
    const before = published.get(ref) ?? null;
    const subject = after ?? before ?? drafts.find((d) => d.ref === ref)?.after;
    if (!subject) continue;
    const change = {
      id: crypto.randomUUID(),
      ref,
      scope: entityScope(subject),
      before,
      after,
      by: state.me.email,
      at,
      version: UNSAVED,
    };
    drafts = recordChange(drafts, change);
  }
  return { ...state, drafts };
}

/** `state` with what the server says its entries are now. A draft stored again goes last, as the server lists them. */
function withEntries(state: ConstellationState, { drafts, gone }: EntriesNow): ConstellationState {
  const refs = new Set([...drafts, ...gone].map((e) => e.ref));
  return {
    ...state,
    workspace:
      gone.length === 0
        ? state.workspace
        : applyChanges(
            state.workspace,
            gone.map(({ ref, published }) => ({ ref, after: published })),
          ),
    drafts: [...state.drafts.filter((d) => !refs.has(d.ref)), ...drafts],
  };
}

export type Failed = (message: string, error: unknown) => void;

export interface SyncOptions {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  /** Gets the state to draw: the server's latest answer with edits still on their way on top. */
  show: (state: ConstellationState) => void;
  /** `status` is set when loading the state got an HTTP error, such as 401 before signing in. */
  fail: (message: string, status?: number) => void;
  /** Someone else changed entries of a save. Shows both texts, and resolves true to save these over theirs. */
  decide: (items: SeenItem[], now: EntriesNow) => Promise<boolean>;
}

export interface Sync {
  /** Fetches the state. Calls made while one is still waiting in line share it. `quiet` keeps errors off screen. */
  load: (quiet?: boolean) => Promise<boolean>;
  /** Fetches the state and resolves to it, or to null when that failed. */
  reload: () => Promise<ConstellationState | null>;
  /**
   * Saves `items` to the shared draft. They show right away, unless `hidden`, and roll back when the save is refused or
   * the person keeps someone else's text; then it resolves false.
   */
  save: (items: DraftItem[], options?: { hidden?: boolean }) => Promise<boolean>;
  /** POSTs to a route that answers with the full state. Its error goes to `failed` when given. */
  write: <T extends ConstellationState>(path: string, body: object, failed?: Failed) => Promise<T | null>;
  /** POSTs to a route that answers with something else, then reloads the state. */
  send: <T>(path: string, body: object) => Promise<T | null>;
  /** Like `send`, for something slow that changes no edit: nothing waits for it, and it throws its error instead of showing it. */
  aside: <T>(path: string, body: object) => Promise<T>;
  /** GETs something the state leaves out. Nothing waits for it, and it throws its error, after which the state reloads. */
  read: <T>(path: string) => Promise<T>;
  /** Asks something that changes nothing, with a GET when it has no `body`. It counts every edit made before it, nothing waits for it, and it throws its error. */
  ask: <T>(path: string, body?: object, signal?: AbortSignal) => Promise<T>;
  /** True while a write hasn't been answered or a person hasn't chosen between two texts; closing the page now would drop it. */
  pending: () => boolean;
}

const NEWER_PAGE = "Constellation is being updated. Reload this page in a moment, then try again.";
// A request that never answers would hold every later edit in line, shown as saved but never sent.
const REQUEST_TIMEOUT_MS = 60_000;

/** Runs requests one at a time, in the order they were made, so an older answer never replaces a newer one. */
export function createSync({ fetch, show, fail, decide }: SyncOptions): Sync {
  let queue: Promise<unknown> = Promise.resolve();
  let confirmed: ConstellationState | null = null;
  let onTheirWay: { items: SeenItem[]; hidden: boolean }[] = [];
  // The server tidies what it stores. A form that saved "A" and then edits on must compare with what "A" became.
  const storedAs = new Map<string, Entity>();
  const textKey = (ref: string, text: Entity | null) => JSON.stringify([ref, text]);
  let issued = 0;
  let applied = 0;
  let waitingLoad: Promise<boolean> | null = null;
  /** The last loaded state and its text. */
  let loaded: { text: string; state: ConstellationState } | null = null;

  async function request(path: string, body?: object, stop?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
    const init: RequestInit =
      body === undefined
        ? { signal }
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal };
    const response = await fetch(path, init);
    if (!response.ok) throw await errorOf(response);
    return response;
  }

  const call = async <T>(path: string, body?: object, stop?: AbortSignal): Promise<T> =>
    (await (await request(path, body, stop)).json()) as T;

  function inLine<T>(task: () => Promise<T>): Promise<T> {
    const result = queue.then(task);
    queue = result.catch(() => undefined);
    return result;
  }

  const draw = () => {
    if (!confirmed) return;
    const edits = onTheirWay.flatMap((e) => (e.hidden ? [] : e.items));
    show(withLocalEdits(confirmed, edits));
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
      const text = await (await request("/api/state")).text();
      // Coming back to the tab loads it again. The same state object redraws nothing, so an open preview isn't worked out again.
      if (loaded?.text !== text) loaded = { text, state: JSON.parse(text) as ConstellationState };
      accept(seq, loaded.state);
      draw();
      return true;
    }).catch((e: unknown) => {
      if (!quiet) fail(messageOf(e), e instanceof HttpError ? e.status : undefined);
      return false;
    });
    waitingLoad = result;
    return result;
  }

  /** `items` with the text each one's person saw. Their own edits on their way count as seen, also hidden ones. */
  function seenItems(items: DraftItem[]): SeenItem[] {
    const mine = onTheirWay.flatMap((e) => e.items);
    const shown = confirmed && items.some((i) => i.base === undefined) ? withLocalEdits(confirmed, mine) : null;
    const texts = new Map((shown ? toEntities(applyChanges(shown.workspace, shown.drafts)) : []).map((e) => [entityRef(e), e]));
    return items.map((item) => {
      const ref = item.after ? entityRef(item.after) : "ref" in item ? item.ref : "";
      if (item.base === undefined) return { ref, after: item.after, base: texts.get(ref) ?? null };
      // A form saved again before its first save is answered still names the text from before the first.
      const base = mine.reduce((seen, i) => (i.ref === ref && sameText(i.base, seen) ? i.after : seen), item.base);
      return { ref, after: item.after, base };
    });
  }

  /** Sends an edit, again over the other text each time the person chooses their own. False when they keep the other one. */
  async function settle(edit: { items: SeenItem[] }): Promise<boolean> {
    for (;;) {
      const items = edit.items.map((i) => ({ ...i, base: storedAs.get(textKey(i.ref, i.base)) ?? i.base }));
      let now: EntriesNow;
      let saved = true;
      try {
        now = await call<EntriesNow>("/api/drafts", { items });
      } catch (e) {
        if (!(e instanceof HttpError && e.now)) throw e;
        now = e.now;
        saved = false;
      }
      const texts = new Map([...now.drafts.map((d) => [d.ref, d.after] as const), ...now.gone.map((g) => [g.ref, g.published] as const)]);
      if (confirmed) confirmed = withEntries(confirmed, now);
      if (saved) {
        for (const { ref, after } of items) {
          const stored = texts.get(ref);
          if (stored && after && !sameText(stored, after)) storedAs.set(textKey(ref, after), stored);
        }
        return true;
      }
      const changed = items.filter((i) => texts.has(i.ref));
      if (!(await decide(changed, now))) return false;
      edit.items = items.map((i) => (texts.has(i.ref) ? { ...i, base: texts.get(i.ref) ?? null } : i));
    }
  }

  async function save(items: DraftItem[], { hidden = false }: { hidden?: boolean } = {}): Promise<boolean> {
    const edit = { items: seenItems(items), hidden };
    onTheirWay.push(edit);
    draw();
    try {
      return await inLine(async () => {
        let saved = false;
        try {
          saved = await settle(edit);
        } finally {
          onTheirWay = onTheirWay.filter((e) => e !== edit);
          if (!saved) handBack(edit.items);
        }
        return saved;
      });
    } catch (e) {
      fail(messageOf(e));
      // The reload's own error would hide the reason this save failed.
      void load(true);
      return false;
    } finally {
      draw();
    }
  }

  /** A later edit made on top of `undone` compares with the text from before it, since the server never had its own. */
  function handBack(undone: SeenItem[]): void {
    for (const later of onTheirWay.flatMap((e) => e.items)) {
      const under = undone.find((i) => i.ref === later.ref && sameText(i.after, later.base));
      if (under) later.base = under.base;
    }
  }

  async function write<T extends ConstellationState>(
    path: string,
    body: object,
    failed: Failed = (message) => fail(message),
  ): Promise<T | null> {
    const batch = { items: [], hidden: true };
    onTheirWay.push(batch);
    const seq = ++issued;
    try {
      const answer = await inLine(() => call<T>(path, body));
      accept(seq, answer);
      return answer;
    } catch (e) {
      failed(messageOf(e), e);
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

  const ask = async <T>(path: string, body?: object, signal?: AbortSignal): Promise<T> => {
    await queue;
    signal?.throwIfAborted();
    return call<T>(path, body, signal).catch((e: unknown) => {
      // Only a server older than this page doesn't know the route.
      throw e instanceof HttpError && e.message === "Not found" ? new HttpError(NEWER_PAGE, e.status) : e;
    });
  };

  const reload = async () => ((await load(true)) ? confirmed : null);

  return { load, reload, save, write, send, aside, read, ask, pending: () => onTheirWay.length > 0 };
}
