import {
  type Entity,
  type Workspace,
  applyChanges,
  entityRef,
  entityScope,
  entryKey,
  recordChange,
  scopeKey,
  scopeOfKey,
  toEntities,
  toWorkspace,
} from "../../src/index.js";
import { type LayerMark, NO_DRAFTS, markOf } from "../../src/marks.js";
import { missingPart } from "../../src/missing-part.js";
import type { ConstellationOverview, EntriesAnswer } from "../../src/server/handler.js";
import type { LayerGlossary, SameText } from "../../src/server/overview.js";
import type { PlacedDraft } from "../../src/server/store.js";

type PlacedEntry = LayerGlossary["entries"][number];

/** An edit with the text its person saw, which the server compares with what it has. */
export interface SeenItem {
  ref: string;
  after: Entity | null;
  base: Entity | null;
}

/** One loaded layer. An entry whose draft is in another layer comes with both, so two layers can hold it. */
export interface Layer {
  publish: number;
  mark: LayerMark;
  entries: PlacedEntry[];
  drafts: PlacedDraft[];
  /** The server said since that it has something else. Loading the layer again is the only thing that settles it. */
  outdated: boolean;
}

/** Everything the page has loaded. Never changed in place, so the same object means nothing is new. */
export interface Kept {
  overview: ConstellationOverview;
  layers: ReadonlyMap<string, Layer>;
}

/** The part of the state a screen shows: published entries, and the drafts on top. */
export interface Shown {
  workspace: Workspace;
  drafts: PlacedDraft[];
}

/** The version of a draft whose save has no answer yet. The server never gives it. */
export const UNSAVED = "unsaved";

export const sameText = (a: Entity | null, b: Entity | null): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Projects and inflection rules come with the overview and again with their layers. The overview's always count. */
const inOverview = (ref: string): boolean => ref.startsWith("project:") || ref.startsWith("inflection:");

const homeOf = (entity: Entity): string => scopeKey(entityScope(entity));

const inOrder = (drafts: PlacedDraft[]): PlacedDraft[] =>
  drafts.toSorted((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.stored - b.stored));

const differs = (layer: Layer, key: string, { publish, layers }: ConstellationOverview): boolean => {
  const now = layers[key] ?? NO_DRAFTS;
  return layer.publish !== publish || layer.mark.mark !== now.mark || layer.mark.moved !== now.moved;
};

/** A new overview, and which of the layers it says are out of date. The same object when it says nothing new. */
export function withOverview(kept: Kept | null, overview: ConstellationOverview): Kept {
  const layers = [...(kept?.layers ?? [])].map(([key, layer]): [string, Layer] => {
    const outdated = differs(layer, key, overview);
    return [key, outdated === layer.outdated ? layer : { ...layer, outdated }];
  });
  if (kept?.overview === overview && layers.every(([key, layer]) => kept.layers.get(key) === layer)) return kept;
  return { overview, layers: new Map(layers) };
}

/** Puts the loaded layers `keys` in place of what was there. They are current, whatever an overview from before them says. */
export function withGlossary(kept: Kept, keys: string[], answer: LayerGlossary): Kept {
  const homes = new Map<string, Set<string>>();
  const note = (ref: string, home: string) => homes.set(ref, (homes.get(ref) ?? new Set()).add(home));
  for (const { entity } of answer.entries) note(entityRef(entity), homeOf(entity));
  for (const d of answer.drafts) note(d.ref, scopeKey(d.scope));
  const layers = new Map(kept.layers);
  for (const key of keys)
    layers.set(key, {
      publish: answer.publish,
      mark: answer.layers[key] ?? NO_DRAFTS,
      entries: answer.entries.filter((e) => homes.get(entityRef(e.entity))?.has(key)),
      drafts: answer.drafts.filter((d) => homes.get(d.ref)?.has(key)),
      outdated: false,
    });
  return { ...kept, layers };
}

/**
 * What the server says the saved entries are now, and which layers it says someone else changed too. The answer has no `moved`
 * marks, which says nothing about them, so the ones from before stay.
 */
export function withSaved(kept: Kept, answer: EntriesAnswer): Kept {
  const refs = new Set([...answer.drafts, ...answer.gone].map((e) => e.ref));
  const { overview } = kept;
  const saved = answer.drafts.filter((d) => inOverview(d.ref));
  const gone = answer.gone.filter((g) => inOverview(g.ref)).map((g) => ({ ref: g.ref, after: g.published }));
  const sources = new Set(overview.sourcesWithEntries);
  for (const [source, filled] of Object.entries(answer.sourcesWithEntries)) filled ? sources.add(source) : sources.delete(source);
  const marks = Object.entries(answer.layers).map(([key, now]) => [key, { ...now, moved: overview.layers[key]?.moved }] as const);
  const published = new Map(answer.gone.map((g) => [g.ref, g.published]));
  const layers = [...kept.layers].map(([key, layer]): [string, Layer] => {
    const homes = new Map(layer.entries.map((e) => [entityRef(e.entity), homeOf(e.entity)]));
    const drafts = inOrder([
      ...layer.drafts.filter((d) => !refs.has(d.ref)),
      ...answer.drafts.filter((d) => scopeKey(d.scope) === key || homes.get(d.ref) === key),
    ]);
    const entries = layer.entries.flatMap((e) => {
      const now = published.get(entityRef(e.entity));
      return now === undefined ? [e] : now && homeOf(now) === key ? [{ ...e, entity: now }] : [];
    });
    const own = drafts.filter((d) => scopeKey(d.scope) === key).map((d) => d.version);
    // Of what's kept here, not what the server says: only then can the next overview tell whether it's still the same.
    const mark: LayerMark = { drafts: own.length, mark: markOf(own), moved: layer.mark.moved };
    const outdated = layer.outdated || layer.publish !== answer.publish || (answer.layers[key] ?? mark).mark !== mark.mark;
    return [key, { ...layer, entries, drafts, mark, outdated }];
  });
  return {
    overview: {
      ...overview,
      workspace: gone.length > 0 ? applyChanges(overview.workspace, gone) : overview.workspace,
      drafts: inOrder([...overview.drafts.filter((d) => !refs.has(d.ref)), ...saved]),
      layers: { ...overview.layers, ...Object.fromEntries(marks) },
      sourcesWithEntries: [...sources],
    },
    layers: new Map(layers),
  };
}

/** The server has no glossary for a project, content source or locale that nobody ever saved. */
function isKnown({ overview }: Kept, key: string): boolean {
  const drafted = overview.drafts.flatMap(({ after }) => (after?.kind === "project" ? [after.value] : []));
  return missingPart(scopeOfKey(key), [...Object.values(overview.workspace.projects), ...drafted]) === null;
}

/** Which of `keys` to load, because they aren't there or are out of date. */
export const toLoad = (kept: Kept, keys: string[]): string[] =>
  keys.filter((key) => isKnown(kept, key) && (kept.layers.get(key)?.outdated ?? true));

export const isLoaded = (kept: Kept, keys: string[]): boolean => keys.every((key) => kept.layers.has(key));

/** The same merge the server does, so the screen shows edits before the server answers. */
export function withEdits<S extends Shown>(shown: S, items: SeenItem[], by: string): S {
  if (items.length === 0) return shown;
  const published = new Map(toEntities(shown.workspace).map((e) => [entityRef(e), e]));
  const at = new Date().toISOString();
  let drafts = shown.drafts;
  for (const { ref, after } of items) {
    const before = published.get(ref) ?? null;
    const subject = after ?? before ?? drafts.find((d) => d.ref === ref)?.after;
    if (!subject) continue;
    const id = crypto.randomUUID();
    drafts = recordChange(drafts, {
      id,
      ref,
      scope: entityScope(subject),
      before,
      after,
      by,
      at,
      version: UNSAVED,
      stored: Number.MAX_SAFE_INTEGER,
    });
  }
  return { ...shown, drafts };
}

/** The overview with `edits` to projects and inflection rules on top. */
export const overviewWith = ({ overview }: Kept, edits: SeenItem[]): ConstellationOverview =>
  withEdits(
    overview,
    edits.filter((e) => inOverview(e.ref)),
    overview.me.email,
  );

/**
 * The state as the layers `keys` have it, in the order of the whole glossary. Of an entry in two layers, the one it's in now says what
 * it is, because the other can be older.
 */
export function glossaryOf(kept: Kept, keys: string[], edits: SeenItem[] = []): Shown {
  const asked = new Set(keys);
  const layers = [...asked].flatMap((key) => {
    const layer = kept.layers.get(key);
    return layer ? [{ key, layer }] : [];
  });
  const loaded = new Set(layers.map((l) => l.key));
  const counts = (key: string, home: string): boolean => home === key || !loaded.has(home);
  const entries = new Map<string, PlacedEntry>();
  const drafts = new Map<string, PlacedDraft>();
  for (const { key, layer } of layers) {
    for (const e of layer.entries) if (counts(key, homeOf(e.entity))) entries.set(entityRef(e.entity), e);
    for (const d of layer.drafts) if (counts(key, scopeKey(d.scope))) drafts.set(d.ref, d);
  }
  const { projects, inflections } = kept.overview.workspace;
  const ordered = [...entries.values()].toSorted((a, b) => a.position - b.position).map((e) => e.entity);
  const shown: Shown = {
    workspace: { ...toWorkspace(ordered), projects, inflections },
    drafts: inOrder([...kept.overview.drafts, ...[...drafts.values()].filter((d) => !inOverview(d.ref))]),
  };
  // With every edit of what one of them puts here, so taking that back or moving it away shows as well.
  const added = new Set(edits.flatMap((e) => (e.after && asked.has(homeOf(e.after)) ? [e.ref] : [])));
  const here = ({ ref }: SeenItem): boolean => inOverview(ref) || entries.has(ref) || drafts.has(ref) || added.has(ref);
  return withEdits(shown, edits.filter(here), kept.overview.me.email);
}

/** What `/api/glossary/same` found, with its drafts applied, beside the projects on screen. */
export function sameTextOf(
  { entries, drafts }: SameText,
  { projects, inflections }: Pick<Workspace, "projects" | "inflections">,
): Workspace {
  return applyChanges({ ...toWorkspace(entries.map((e) => e.entity)), projects, inflections }, drafts);
}

/** Whether an answer about the entry `ref` found what has `text`. Someone can change the entry's text before or after it is asked about. */
export function isAboutText({ entries, drafts }: SameText, ref: string, text: string): boolean {
  const entity = drafts.find((d) => d.ref === ref)?.after ?? entries.find((e) => entityRef(e.entity) === ref)?.entity;
  return (entity?.kind === "rule" || entity?.kind === "dnt" || entity?.kind === "term") && entryKey(entity.value) === text;
}

/** How many drafts there are anywhere, with `edits` on top. */
export function draftCount(kept: Kept, edits: SeenItem[]): number {
  const saved = Object.values(kept.overview.layers).reduce((sum, layer) => sum + layer.drafts, 0);
  if (edits.length === 0) return saved;
  const refs = new Set(edits.map((e) => e.ref));
  const all = glossaryOf(kept, [...kept.layers.keys()]);
  const before: Shown = {
    workspace: toWorkspace(toEntities(all.workspace).filter((e) => refs.has(entityRef(e)))),
    drafts: all.drafts.filter((d) => refs.has(d.ref)),
  };
  return saved + withEdits(before, edits, "").drafts.length - before.drafts.length;
}
