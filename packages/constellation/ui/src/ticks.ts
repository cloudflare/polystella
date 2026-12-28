import type { ConstellationState } from "../../src/server/index.js";

/** A pending change with the version the server last gave it. */
export type Draft = ConstellationState["drafts"][number];

/**
 * What became of the drafts on screen when the publish dialog opened, and of those ticked since (`ticks`, by ref). A tick
 * is for the version it was given to, so a draft that changes loses it until someone ticks what it says now.
 */
export function followDrafts(drafts: Draft[], opened: Draft[], ticks: ReadonlyMap<string, Draft>) {
  const refs = new Set(drafts.map((d) => d.ref));
  const now = new Set(drafts.map((d) => `${d.ref}\n${d.version}`));
  const differs = [...opened, ...ticks.values()].filter((d) => refs.has(d.ref) && !now.has(`${d.ref}\n${d.version}`));
  return {
    ticked: new Set(drafts.filter((d) => ticks.get(d.ref)?.version === d.version).map((d) => d.ref)),
    changed: new Set(differs.map((d) => d.ref)),
    /** Ticked drafts someone else published, discarded or sent for approval. */
    gone: [...ticks.values()].filter((d) => !refs.has(d.ref)),
  };
}
