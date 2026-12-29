import { useEffect, useState } from "react";
import type { DraftList } from "../../src/server/drafts.js";
import { type Loaded, listLoader } from "./draft-list";
import { useStore } from "./state";

/** Every draft by glossary, without what it says. */
export function useDraftList(): Loaded & { load: () => Promise<DraftList | null> } {
  const { server, ask } = useStore();
  const [loaded, setLoaded] = useState<Loaded>({ list: null, error: null });
  const [load] = useState(() => listLoader(ask, setLoaded));

  // The state loads again when someone comes back to the tab, and changes with every draft.
  // shortcut: only while the state holds the drafts; once it doesn't, load the list on the tab's focus here.
  useEffect(() => void load(), [load, server]);

  return { ...loaded, load };
}
