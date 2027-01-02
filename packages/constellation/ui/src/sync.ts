import { type Entity, applyChanges, entityRef, toEntities } from "../../src/index.js";
import type { ConstellationOverview, EntriesAnswer } from "../../src/server/handler.js";
import type { LayerGlossary } from "../../src/server/overview.js";
import { type Kept, type SeenItem, glossaryOf, overviewWith, sameText, toLoad, withGlossary, withOverview, withSaved } from "./layers";

export { type SeenItem, UNSAVED } from "./layers";

/** An entity to save, or a ref to delete. `base` is the text a form opened with; without it, the text on screen now. */
export type DraftItem = ({ after: Entity } | { ref: string; after: null }) & { base?: Entity | null | undefined };

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class HttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** What the entries of a refused save say now, when someone else changed them. */
    readonly now?: EntriesAnswer | undefined,
    /** Tells apart refusals the app answers differently, such as `PUBLISHED_SINCE`. */
    readonly code?: string | undefined,
  ) {
    super(message);
  }
}

// The server and this page differ, or something in between refuses it. Nobody can tell which, so this only says what can help.
const WRONG_METHOD =
  "Constellation didn't accept this request. Copy any text you haven't saved, then reload this page. That can help if Constellation was just updated.";

async function errorOf(response: Response): Promise<HttpError> {
  const body = (await response.json().catch(() => null)) as Partial<EntriesAnswer & { error: unknown; code: unknown }> | null;
  const said = typeof body?.error === "string" ? body.error : `${response.status} ${response.statusText}`;
  const message = response.status === 405 ? WRONG_METHOD : said;
  const now = body?.drafts && body.gone ? (body as EntriesAnswer) : undefined;
  return new HttpError(message, response.status, now, typeof body?.code === "string" ? body.code : undefined);
}

export const errorMessage = async (response: Response): Promise<string> => (await errorOf(response)).message;

/** Why the layers of a glossary couldn't be loaded. `status` is set when the server said so. */
export interface Problem {
  message: string;
  status?: number | undefined;
}

/** What to draw. */
export interface Screen {
  /** The overview, with edits to projects and inflection rules that are still on their way on top. */
  server: ConstellationOverview;
  kept: Kept;
  /** Every edit still on its way, unless hidden. */
  edits: SeenItem[];
  /** The layers to show. One of these can be out of date, but only while it loads again or has a problem. */
  ready: ReadonlySet<string>;
  /** By `partKey`. */
  problems: ReadonlyMap<string, Problem>;
}

/** Names layers that are loaded and shown together. */
export const partKey = (layers: string[]): string => layers.join();

export type Failed = (message: string, error: unknown) => void;

export interface SyncOptions {
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  show: (screen: Screen) => void;
  /** `status` is set when loading the overview got an HTTP error, such as 401 before signing in. */
  fail: (message: string, status?: number) => void;
  /** Someone else changed entries of a save. Shows both texts, and resolves true to save these over theirs. */
  decide: (items: SeenItem[], now: EntriesAnswer) => Promise<boolean>;
}

export interface Sync {
  /**
   * Fetches the overview, and the open layers it says are out of date. Calls made while one is still waiting in line share it.
   * `quiet` keeps errors off screen, and then changes nothing on it.
   */
  load: (quiet?: boolean) => Promise<boolean>;
  /** The same quietly, resolving to the overview, or to null when that failed. */
  reload: () => Promise<ConstellationOverview | null>;
  /** Names the glossaries on screen, each by its layers, and loads what they lack, one after another. */
  open: (parts: string[][]) => void;
  /** Tries the glossaries again that have a problem. */
  retry: () => void;
  /**
   * Saves `items` to the shared draft. They show right away, unless `hidden`, and roll back when the save is refused or
   * the person keeps someone else's text; then it resolves false.
   */
  save: (items: DraftItem[], options?: { hidden?: boolean }) => Promise<boolean>;
  /** POSTs to a route that answers with the overview. Its error goes to `failed` when given. */
  write: <T extends ConstellationOverview>(path: string, body: object, failed?: Failed) => Promise<T | null>;
  /** POSTs to a route that answers with something else, then loads again. */
  send: <T>(path: string, body: object) => Promise<T | null>;
  /** Like `send`, for something slow that changes no edit: nothing waits for it, and it throws its error instead of showing it. */
  aside: <T>(path: string, body: object) => Promise<T>;
  /** GETs something the page doesn't keep. Nothing waits for it, and it throws its error, after which this loads again. */
  read: <T>(path: string) => Promise<T>;
  /** Asks something that changes nothing, with a GET when it has no `body`. It counts every edit made before it, nothing waits for it, and it throws its error. */
  ask: <T>(path: string, body?: object, signal?: AbortSignal) => Promise<T>;
  /** True while a write hasn't been answered or a person hasn't chosen between two texts; closing the page now would drop it. */
  pending: () => boolean;
}

const NEWER_PAGE = "Constellation is being updated. Reload this page in a moment, then try again.";
// A request that never answers would hold every later edit in line, shown as saved but never sent.
const REQUEST_TIMEOUT_MS = 60_000;
const BUSY = "People are publishing right now, so this kept changing while it loaded.";
const TRIES = 3;

/** Only a server older than this page doesn't know a route. */
const orNewerPage = (e: unknown): never => {
  throw e instanceof HttpError && e.message === "Not found" ? new HttpError(NEWER_PAGE, e.status) : e;
};

/** Runs requests one at a time, in the order they were made, so an older answer never replaces a newer one. */
export function createSync({ fetch, show, fail, decide }: SyncOptions): Sync {
  let queue: Promise<unknown> = Promise.resolve();
  /**
   * Only changed by whoever is in line, and only to layers and an overview that go together.
   * shortcut: every opened layer stays until the page closes; let go of the oldest when a tab's memory becomes a problem.
   */
  let kept: Kept | null = null;
  let wanted: string[][] = [];
  let ready = new Set<string>();
  let problems = new Map<string, Problem>();
  let filling: { part: string[]; stop: AbortController } | null = null;
  let fillWaits = false;
  let onTheirWay: { items: SeenItem[]; hidden: boolean }[] = [];
  // The server tidies what it stores. A form that saved "A" and then edits on must compare with what "A" became.
  const storedAs = new Map<string, Entity>();
  const textKey = (ref: string, text: Entity | null) => JSON.stringify([ref, text]);
  let waitingLoad: Promise<boolean> | null = null;
  /** The last loaded overview and its text. */
  let loaded: { text: string; overview: ConstellationOverview } | null = null;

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
    if (!kept) return;
    const { layers } = kept;
    for (const key of wanted.flat()) if (layers.get(key)?.outdated === false) ready.add(key);
    const edits = onTheirWay.flatMap((e) => (e.hidden ? [] : e.items));
    show({ server: overviewWith(kept, edits), kept, edits, ready: new Set(ready), problems: new Map(problems) });
  };

  async function getOverview(): Promise<ConstellationOverview> {
    const text = await (await request("/api/overview").catch(orNewerPage)).text();
    // Coming back to the tab loads it again. The same object redraws nothing, so an open preview isn't worked out again.
    if (loaded?.text !== text) loaded = { text, overview: JSON.parse(text) as ConstellationOverview };
    return loaded.overview;
  }

  const getGlossary = (layers: string[], stop?: AbortSignal): Promise<LayerGlossary> =>
    call<LayerGlossary>(`/api/glossary?${new URLSearchParams(layers.map((layer) => ["layer", layer])).toString()}`, undefined, stop).catch(
      orNewerPage,
    );

  /** `next` with the layers `part` loaded, and the overview of the same publish. */
  async function filled(next: Kept, part: string[], stop: AbortSignal): Promise<Kept> {
    for (let tries = 1; ; tries++) {
      const missing = toLoad(next, part);
      if (missing.length === 0) return next;
      if (tries > TRIES) throw new Error(BUSY);
      try {
        const answer = await getGlossary(missing, stop);
        next = withGlossary(next, missing, answer);
        if (answer.publish !== next.overview.publish) next = withOverview(next, await getOverview());
      } catch (e) {
        // Someone else may have deleted the project. The overview then says so, and the screen leaves it.
        if (!(e instanceof HttpError && e.status === 404)) throw e;
        next = withOverview(next, await getOverview());
        // With nothing gone, asking again would fail the same way. Otherwise the shared lists among `missing` can still load.
        if (toLoad(next, missing).length === missing.length) throw e;
      }
    }
  }

  /** `next` with `part` loaded, or as it was with a problem noted. Throws it instead when `quiet`. */
  async function fill(next: Kept, part: string[], quiet = false): Promise<Kept> {
    const stop = new AbortController();
    filling = { part, stop };
    try {
      const now = await filled(next, part, stop.signal);
      problems.delete(partKey(part));
      return now;
    } catch (e) {
      if (stop.signal.aborted) return next;
      if (quiet) throw e;
      problems.set(partKey(part), { message: messageOf(e), status: e instanceof HttpError ? e.status : undefined });
      return next;
    } finally {
      filling = null;
    }
  }

  const nextPart = (): string[] | undefined => {
    const now = kept;
    return now ? wanted.find((part) => !problems.has(partKey(part)) && toLoad(now, part).length > 0) : undefined;
  };

  /** Loads what the open glossaries lack, each in its own turn, so a save waits for one of them at most. */
  function fillNext(): void {
    if (fillWaits || !nextPart()) return;
    fillWaits = true;
    void inLine(async () => {
      fillWaits = false;
      const part = nextPart();
      if (kept && part) kept = await fill(kept, part);
      draw();
    }).then(fillNext);
  }

  /** The first overview and glossary, asked for at the same time. */
  async function first(part: string[]): Promise<Kept> {
    const [overview, answer] = await Promise.all([getOverview(), part.length > 0 ? getGlossary(part).catch(() => null) : null]);
    const next = withOverview(null, overview);
    return answer ? withOverview(withGlossary(next, part, answer), overview) : next;
  }

  function load(quiet = false): Promise<boolean> {
    if (waitingLoad) return waitingLoad;
    const result = inLine(async () => {
      waitingLoad = null;
      const part = wanted[0] ?? [];
      const next = kept ? withOverview(kept, await getOverview()) : await first(part);
      kept = await fill(next, wanted[0] ?? [], quiet && kept !== null);
      for (const other of wanted.slice(1)) problems.delete(partKey(other));
      draw();
      fillNext();
      return true;
    }).catch((e: unknown) => {
      if (!quiet) fail(messageOf(e), e instanceof HttpError ? e.status : undefined);
      return false;
    });
    waitingLoad = result;
    return result;
  }

  function open(parts: string[][]): void {
    if (parts.map(partKey).join(";") === wanted.map(partKey).join(";")) return;
    wanted = parts;
    const keys = new Set(parts.flat());
    // Under a new name, a layer that both glossaries have counts only when it's current.
    ready = new Set([...ready].filter((key) => keys.has(key) && kept?.layers.get(key)?.outdated === false));
    problems = new Map();
    if (filling && !filling.part.every((key) => keys.has(key))) filling.stop.abort();
    draw();
    fillNext();
  }

  function retry(): void {
    problems = new Map();
    draw();
    fillNext();
  }

  /** `items` with the text each one's person saw. Their own edits on their way count as seen, also hidden ones. */
  function seenItems(items: DraftItem[]): SeenItem[] {
    const mine = onTheirWay.flatMap((e) => e.items);
    const shown = kept && items.some((i) => i.base === undefined) ? glossaryOf(kept, wanted.flat(), mine) : null;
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
      let now: EntriesAnswer;
      let saved = true;
      try {
        now = await call<EntriesAnswer>("/api/drafts", { items });
      } catch (e) {
        if (!(e instanceof HttpError && e.now)) throw e;
        now = e.now;
        saved = false;
      }
      const texts = new Map([...now.drafts.map((d) => [d.ref, d.after] as const), ...now.gone.map((g) => [g.ref, g.published] as const)]);
      // Only a server older than this page answers without them.
      if (!now.layers) throw new Error(NEWER_PAGE);
      if (kept) kept = withSaved(kept, now);
      catchUp(now);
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

  /** Loads what a save said others changed. A publish in between changed the overview too, and what's still old after that gets a problem. */
  function catchUp(now: EntriesAnswer): void {
    if (kept && kept.overview.publish !== now.publish) void load(true).then(fillNext);
    else fillNext();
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

  async function write<T extends ConstellationOverview>(
    path: string,
    body: object,
    failed: Failed = (message) => fail(message),
  ): Promise<T | null> {
    const batch = { items: [], hidden: true };
    onTheirWay.push(batch);
    try {
      return await inLine(async () => {
        const answer = await call<T>(`${path}?answer=overview`, body);
        // It went through, so its caller goes on, but a server older than this page can't say what to load.
        if (!answer.layers) fail(NEWER_PAGE);
        else kept = await fill(withOverview(kept, answer), wanted[0] ?? []);
        return answer;
      });
    } catch (e) {
      failed(messageOf(e), e);
      // The reload's own error would hide the reason this write failed.
      void load(true);
      return null;
    } finally {
      onTheirWay = onTheirWay.filter((b) => b !== batch);
      draw();
      fillNext();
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
    return call<T>(path, body, signal).catch(orNewerPage);
  };

  const reload = async () => ((await load(true)) ? (kept?.overview ?? null) : null);

  return { load, reload, open, retry, save, write, send, aside, read, ask, pending: () => onTheirWay.length > 0 };
}
