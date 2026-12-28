import { Banner, Button, Loader } from "@cloudflare/kumo";
import { WarningCircleIcon } from "@phosphor-icons/react";
import { type ReactNode, createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { ALL_LOCALES, ALL_SOURCES, type Entity, SHARED, type Scope, type Workspace, applyChanges } from "../../src/index.js";
import type { ConstellationState } from "../../src/server/index.js";
import { scopeLabel } from "./describe";
import { type AuthStatus, SignIn, authStatus, linkToken } from "./SignIn";
import { type Conflict, ConflictDialog } from "./ConflictDialog";
import { type DraftItem, type Failed, type Sync, createSync, errorMessage, messageOf } from "./sync";

export { personName } from "./describe";

export type Tab = "rules" | "humans" | "dnt" | "terms" | "inflections" | "models" | "projects" | "activity";

interface Store {
  server: ConstellationState;
  /** The published workspace with every draft applied. Screens show and edit this. */
  draft: Workspace;
  label: (scope: Scope) => string;
  tab: Tab;
  setTab: (tab: Tab) => void;
  view: Scope;
  setView: (view: Scope) => void;
  publishOpen: boolean;
  setPublishOpen: (open: boolean) => void;
  error: string | null;
  setError: (error: string | null) => void;
  /**
   * Shows edits in the draft right away, unless `hidden`, then saves them. Resolves false after undoing them, because the
   * save failed or because the person kept what someone else saved meanwhile.
   */
  edit: (items: DraftItem[], options?: { hidden?: boolean }) => Promise<boolean>;
  save: (...entities: Entity[]) => Promise<boolean>;
  remove: (...refs: string[]) => Promise<boolean>;
  /** POSTs to a route that answers with the full state. Resolves null after showing the error, or giving it to `failed`. */
  act: <Extra extends object = object>(path: string, body?: object, failed?: Failed) => Promise<(ConstellationState & Extra) | null>;
  /** POSTs to a route that answers with something else, then reloads the state. */
  post: <T>(path: string, body: object) => Promise<T | null>;
  /** Like `post`, but later edits don't wait for it, and it throws its error instead of showing it. */
  aside: <T>(path: string, body: object) => Promise<T>;
  /** GETs something the state leaves out. Throws its error, after which the state reloads. */
  read: <T>(path: string) => Promise<T>;
  ask: Sync["ask"];
  reload: Sync["reload"];
  download: (url: string) => Promise<void>;
}

export const newId = (): string => crypto.randomUUID();

/** Clicks a link to an object URL, freeing it once the browser has started the download. */
export function saveFile(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  Object.assign(document.createElement("a"), { href, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(href), 0);
}

const StoreContext = createContext<Store | null>(null);

export function StoreProvider({ children }: { children: ReactNode }) {
  const [server, setServer] = useState<ConstellationState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("rules");
  const [view, setView] = useState<Scope>({ project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES });
  const [publishOpen, setPublishOpen] = useState(false);
  const [auth, setAuth] = useState<AuthStatus | null>(null);
  const [token, setToken] = useState(() => linkToken(location.hash));
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const [sync] = useState(() =>
    createSync({
      fetch: (path, init) => fetch(path, init),
      show: (state) => {
        setAuth(null);
        setServer(state);
      },
      // Only a 401 with built-in sign-in turned on means "sign in"; anything else stays an error.
      fail: (message, status) => {
        if (status === 401) void authStatus().then((found) => (found ? setAuth(found) : setError(message)));
        else setError(message);
      },
      decide: (items, now) =>
        new Promise((resolve) => {
          const choose = (mine: boolean) => {
            setConflict(null);
            resolve(mine);
          };
          setConflict({ items, now, choose });
        }),
    }),
  );

  // The token stays in memory only, so leaving the page doesn't keep a usable link in history or session restore.
  useEffect(() => {
    if (token) history.replaceState(null, "", location.pathname + location.search);
  }, [token]);

  useEffect(() => {
    const readHash = () => setToken(linkToken(location.hash));
    window.addEventListener("hashchange", readHash);
    return () => window.removeEventListener("hashchange", readHash);
  }, []);

  useEffect(() => {
    void sync.load();
    // Someone else may have published or edited while this tab was in the background.
    const refresh = () => {
      if (document.visibilityState === "visible") void sync.load(true);
    };
    const warnUnsaved = (event: BeforeUnloadEvent) => {
      if (sync.pending()) event.preventDefault();
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    window.addEventListener("beforeunload", warnUnsaved);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("beforeunload", warnUnsaved);
    };
  }, [sync]);

  const edit = useCallback(
    async (items: DraftItem[], options?: { hidden?: boolean }) => items.length === 0 || sync.save(items, options),
    [sync],
  );

  const download = useCallback(async (url: string) => {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(await errorMessage(response));
      const name = /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "export";
      saveFile(await response.blob(), name);
    } catch (e) {
      setError(messageOf(e));
    }
  }, []);

  const draft = useMemo(() => server && applyChanges(server.workspace, server.drafts), [server]);

  // A link is shown even to someone signed in: they may be adding a passkey on another device.
  if (token || (auth && !server))
    return (
      <SignIn
        link={token}
        status={auth}
        onDone={() => {
          history.replaceState(null, "", location.pathname + location.search);
          setToken(null);
          setError(null);
          void sync.load();
        }}
      />
    );

  if (!server || !draft) {
    return (
      <div className="grid min-h-screen place-items-center p-4">
        {error ? (
          <Banner
            className="max-w-md"
            variant="error"
            icon={<WarningCircleIcon />}
            title="Couldn't load Constellation"
            description={error}
            action={
              <Button
                onClick={() => {
                  setError(null);
                  void sync.load();
                }}
              >
                Try again
              </Button>
            }
          />
        ) : (
          <Loader />
        )}
      </div>
    );
  }

  const store: Store = {
    server,
    draft,
    label: (scope) => scopeLabel(scope, draft.projects),
    tab,
    setTab,
    view,
    setView,
    publishOpen,
    setPublishOpen,
    error,
    setError,
    edit,
    save: (...entities) => edit(entities.map((after) => ({ after }))),
    remove: (...refs) => edit(refs.map((ref) => ({ ref, after: null }))),
    act: <Extra extends object = object>(path: string, body: object = {}, failed?: Failed) =>
      sync.write<ConstellationState & Extra>(path, body, failed),
    post: (path, body) => sync.send(path, body),
    aside: sync.aside,
    read: sync.read,
    ask: sync.ask,
    reload: sync.reload,
    download,
  };
  return (
    <StoreContext value={store}>
      {children}
      <ConflictDialog conflict={conflict} />
    </StoreContext>
  );
}

export function useStore(): Store {
  const store = useContext(StoreContext);
  if (!store) throw new Error("useStore must be used inside StoreProvider");
  return store;
}
