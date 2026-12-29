import { type Change, type Entity, applyChanges, changeScopes, entityRef, entityScope, toEntities, toWorkspace } from "../changes.js";
import { type DeletionImpact, type RemovedScope, inRemoved } from "../deletions.js";
import { digestLines, digestOf, viewDiffs } from "../digest.js";
import { SHARED, type Workspace, scopeKey } from "../model.js";
import { type ReleasePlan, planReleases } from "../releases.js";
import type { SqlDatabase } from "./sql.js";
import { type PlacedEntry, loadEntries, loadEntriesInParts, loadProjectIds, workspaceOf } from "./store.js";

/** What the checks of `changes` look at: the entries they change, those entries' projects, and the markers beside a changed one. */
export const loadChanged = (
  db: SqlDatabase,
  changes: (Pick<Change, "ref" | "after"> & Partial<Pick<Change, "scope" | "before">>)[],
): Promise<PlacedEntry[]> => {
  const scopes = changes.flatMap(({ scope, before, after }) =>
    [scope ?? [], ...[before, after].map((e) => (e ? entityScope(e) : []))].flat(),
  );
  const refs = [...changes.map((c) => c.ref), ...scopes.map((s) => `project:${s.project}`)];
  const markersIn = changes.flatMap((c) => (c.after?.kind === "marker" ? [scopeKey(c.after.value.scope)] : []));
  return loadEntries(
    db,
    `WHERE ref IN (SELECT value FROM json_each(?)
       UNION SELECT ref FROM entities WHERE layer IN (SELECT value FROM json_each(?)) AND ref GLOB 'marker:*')`,
    [JSON.stringify([...new Set(refs)]), JSON.stringify([...new Set(markersIn)])],
  );
};

/**
 * Every project whose glossaries or review flags `changes` can alter, in the order a publish lists its releases. One left
 * out here would silently get no release. Only the shared layers reach other projects, and they reach all of them, with
 * SHARED for their own flags. `changed` is what `loadChanged` gives.
 */
export async function reachedProjects(db: SqlDatabase, changes: Change[], changed: Workspace): Promise<string[]> {
  const named = new Set(changes.flatMap(changeScopes).map((s) => s.project));
  const { projects, layered } = named.has(SHARED) ? await loadProjectIds(db) : { projects: Object.keys(changed.projects), layered: [] };
  const added = Object.keys(applyChanges(changed, changes).projects);
  // Added ones come before what deleted projects left, because an added one may have the id of such leftovers.
  const ids = [...projects, ...added, ...layered, ...named];
  // `changed` can hold more than these changes: a preview reads it once for all picked drafts.
  const reached = named.has(SHARED) ? ids : ids.filter((id) => named.has(id));
  // In an object, like a workspace's projects, because that lists ids that are whole numbers first.
  return Object.keys(Object.fromEntries(reached.map((id) => [id, true])));
}

/** One project and the shared lists, before and after some changes. Nothing else is needed for its releases, flags and fingerprint. */
export interface ProjectPart {
  before: Workspace;
  after: Workspace;
}

export interface ProjectParts {
  projects: string[];
  /** Reads one project. The last one is kept, so a change to a single project reads it once however often it's asked for. */
  read(project: string): Promise<ProjectPart>;
}

/** Reads what `changes` alter one project after another, never several at once. */
export async function projectParts(db: SqlDatabase, changes: Change[], changed: PlacedEntry[]): Promise<ProjectParts> {
  const projects = await reachedProjects(db, changes, workspaceOf(changed));
  const shared = await loadEntriesInParts(db, SHARED);
  let last: { project: string; part: ProjectPart } | undefined;
  return {
    projects,
    async read(project) {
      if (last?.project === project) return last.part;
      last = undefined;
      const inPart = (e: Entity): boolean => [SHARED, project].includes(entityScope(e).project);
      const partOf = (ws: Workspace): Workspace => toWorkspace(toEntities(ws).filter(inPart));
      // With every changed entry, because one that moves here from another project keeps its place.
      const before = workspaceOf(shared, changed, project === SHARED ? [] : await loadEntriesInParts(db, project));
      const part = { before: partOf(before), after: partOf(applyChanges(before, changes)) };
      last = { project, part };
      return part;
    },
  };
}

/**
 * One project as publishing `changes` leaves it, and the releases it gets. The entries a removal deletes count too, because
 * a release can come from them alone, so a preview and the publish both have to ask here.
 */
export function releasePart(part: ProjectPart, changes: Change[], removed: RemovedScope[]): { after: Workspace; plans: ReleasePlan[] } {
  const cleanup = toEntities(part.after)
    .filter((e) => e.kind !== "project" && inRemoved(removed, entityScope(e)))
    .map((e): Change => ({ id: "", ref: entityRef(e), scope: entityScope(e), before: e, after: null, by: "", at: "" }));
  const after = applyChanges(part.after, cleanup);
  return { after, plans: planReleases(part.before, after, [...changes, ...cleanup]) };
}

/** `previewDigest`, one project after another. */
export async function digestOfParts(
  { projects, read }: ProjectParts,
  impact: DeletionImpact<Pick<Change, "ref" | "scope">> | null,
): Promise<string> {
  const lines: string[] = [];
  for (const project of projects) {
    const { before, after } = await read(project);
    lines.push(...digestLines(viewDiffs(before, after)));
  }
  return digestOf(lines, impact);
}
