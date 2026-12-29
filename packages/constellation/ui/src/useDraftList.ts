import { useEffect, useState } from "react";
import type { DraftList } from "../../src/server/drafts.js";
import { type Loaded, listLoader } from "./draft-list";
import { useStore } from "./state";

/** Every draft by glossary, without what it says. */
export function useDraftList(): Loaded & { load: () => Promise<DraftList | null> } {
  const { server, ask } = useStore();
  const [loaded, setLoaded] = useState<Loaded>({ list: null, error: null });
  const [load] = useState(() => listLoader(ask, setLoaded));

  // The overview has the last publish and a mark for each layer's drafts, so it changes with whatever the list says, and it
  // loads again when someone comes back to the tab.
  useEffect(() => void load(), [load, server]);

  return { ...loaded, load };
}
