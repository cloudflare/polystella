import { useEffect, useState } from "react";
import type { DraftList } from "../../src/server/drafts.js";
import { type Loaded, listLoader } from "./draft-list";
import { useStore } from "./state";

/** Every draft by glossary, without what it says. It loads again when the state changes and when someone comes back to the tab. */
export function useDraftList(): Loaded & { load: () => Promise<DraftList | null> } {
  const { server, ask } = useStore();
  const [loaded, setLoaded] = useState<Loaded>({ list: null, error: null });
  const [load] = useState(() => listLoader(ask, setLoaded));

  useEffect(() => void load(), [load, server]);

  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [load]);

  return { ...loaded, load };
}
