import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Change,
  type DeletionImpact,
  type Entity,
  type LayerModelSettings,
  type Marker,
  type Person,
  type Project,
  type Release,
  type RetiredSource,
  SHARED,
  type Scope,
  type Workspace,
  applyChanges,
  buildBundle,
  buildDefaultLocales,
  canPublish,
  changeScopes,
  deletionImpact,
  entityRef,
  entityScope,
  findConflicts,
  inRemoved,
  isDeletedProject,
  nextReleases,
  planReleases,
  previewDigest,
  raisedReviews,
  recordChange,
  releaseLabel,
  removalLabel,
  sameEntry,
  sameScope,
  scopeKey,
  sourceLocales,
  toEntities,
} from "../src/index.js";
import type { RequestSummary } from "../src/requests.js";
import type { SqlDatabase } from "../src/server/index.js";
import {
  loadDrafts,
  loadModelSettings,
  loadPeople,
  loadReleases,
  loadRequests,
  loadRetiredSources,
  loadReviews,
  loadServiceAccounts,
  loadSourceDelivery,
  loadWorkspace,
} from "../src/server/store.js";

// The referee for publishing: how the server worked everything out while it read every entry of every project at once.
// Written out again here, so the way the server reads now is compared with something it doesn't share. Don't make it faster.

/** What the server has to answer when it refuses. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Everything a publish leaves behind, apart from times and random ids. */
export interface Published {
  /** Every published entry, in order. */
  entities: Entity[];
  releases: Omit<Release, "at">[];
  /** `project/source` to its two files. */
  files: Record<string, [bundle: string, defaults: string]>;
  raised: { ref: string; reason: string }[];
  retired: string[];
  impact: DeletionImpact | null;
  /** The names the activity feed gives the releases, or the number of changes. */
  names: string;
  closed: { id: string; detail: string }[];
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;

function missingScope(ws: Workspace, scope: Scope): string | null {
  if (scope.project === SHARED) return null;
  const project = ws.projects[scope.project];
  if (!project) return `There's no project ${scope.project}`;
  const source = project.sources.find((s) => s.id === scope.source);
  if (scope.source !== ALL_SOURCES && !source) return `${project.name} has no source ${scope.source}`;
  const used = source ? sourceLocales(project, source.id) : project.locales;
  if (scope.locale !== ALL_LOCALES && !used.includes(scope.locale)) {
    return `${source ? `${project.name} · ${source.name}` : project.name} doesn't use ${scope.locale}`;
  }
  return null;
}

const duplicateMarker = (ws: Workspace, marker: Marker): boolean =>
  ws.markers.some((m) => m.id !== marker.id && m.list === marker.list && sameScope(m.scope, marker.scope) && sameEntry(m, marker));

const reusedId = (project: Project, retired: RetiredSource[]): string | null => {
  if (isDeletedProject(project.id, retired)) return `The project id ${project.id} was deleted and can't be used again`;
  const reused = project.sources.find((s) => retired.some((r) => r.project === project.id && r.source === s.id));
  return reused ? `The source id ${reused.id} was deleted from ${project.name} and can't be used again` : null;
};

export async function wholeImpact(
  db: SqlDatabase,
  admins: string[],
  published: Workspace,
  changes: Change[],
  approving?: string,
): Promise<DeletionImpact | null> {
  const [drafts, requests, reviews, sourceDelivery, people, serviceAccounts, modelSettings] = await Promise.all([
    loadDrafts(db),
    loadRequests(db),
    loadReviews(db),
    loadSourceDelivery(db),
    loadPeople(db),
    loadServiceAccounts(db),
    loadModelSettings(db) as Promise<LayerModelSettings[]>,
  ]);
  const everyone = people.map((p) => ({ ...p, admin: admins.includes(p.email) }));
  return deletionImpact(
    { workspace: published, drafts, requests, reviews, sourceDelivery, people: everyone, serviceAccounts, modelSettings },
    changes,
    approving,
  );
}

/** The fingerprint a request for `changes` gets, and the one a publish of them has to confirm. */
export async function wholeDigest(db: SqlDatabase, admins: string[], changes: Change[], approving?: string): Promise<string> {
  const published = await loadWorkspace(db);
  return previewDigest(published, changes, await wholeImpact(db, admins, published, changes, approving));
}

async function blockedBy(db: SqlDatabase, requests: RequestSummary[]): Promise<string> {
  const names = await namesOf(db);
  const named = requests.map((r) => `${names(r.by)}'s request${r.note ? ` “${r.note}”` : ""} from ${r.at.slice(0, 10)} (${r.id})`);
  const one = requests.length === 1;
  return `This would remove part of ${named.join(", ")}, which also ${one ? "changes" : "change"} things outside what's removed. Withdraw ${one ? "it" : "them"}, or ask for changes, first.`;
}

export async function namesOf(db: SqlDatabase): Promise<(by: string) => string> {
  const [people, accounts] = await Promise.all([loadPeople(db), loadServiceAccounts(db)]);
  return (by) => {
    const account = accounts.find((a) => by === `service-account:${a.id}`);
    return account ? `${account.name} (service account)` : (people.find((p) => p.email === by)?.name ?? by);
  };
}

/** What publishing `changes` does to everything stored, or a `Refused`. It writes nothing. */
export async function wholePublish(
  db: SqlDatabase,
  admins: string[],
  me: Person,
  changes: Change[],
  note: string,
  check: { confirmed?: string | undefined; requested?: string | undefined; requestId?: string | undefined },
): Promise<Published> {
  const [published, releases, retired] = await Promise.all([loadWorkspace(db), loadReleases(db), loadRetiredSources(db)]);
  const assertCovers = (scopes: Scope[]): void => {
    const denied = [...new Set(scopes.filter((s) => !canPublish(me.grants, s, retired)).map(scopeKey))];
    if (denied.length > 0) throw new Refused(403, `You can't publish to ${denied.join(", ")}. Request approval instead.`);
  };
  assertCovers(changes.flatMap(changeScopes));
  const edited = applyChanges(published, changes);
  const publishedRefs = new Set(toEntities(published).map(entityRef));
  for (const { ref, before, after } of changes) {
    const problem = after
      ? after.kind === "project"
        ? reusedId(after.value, retired)
        : missingScope(edited, after.value.scope)
      : before && before.kind !== "project" && !publishedRefs.has(ref)
        ? missingScope(published, before.value.scope)
        : null;
    if (problem)
      throw new Refused(409, `${problem}, so these changes can't be published. Discard them, or include the change that adds it.`);
  }
  if (findConflicts(published, changes).length > 0)
    throw new Refused(409, "Someone published over some of these changes. Review them first.");
  if (changes.some((c) => c.after?.kind === "marker" && duplicateMarker(edited, c.after.value))) {
    throw new Refused(409, "Another entry already turns that entry on or off in the same layer. Reset one of them first.");
  }
  const impact = await wholeImpact(db, admins, published, changes, check.requestId);
  if (impact) {
    assertCovers(impact.requires);
    if (impact.blocks.length > 0) throw new Refused(409, await blockedBy(db, impact.blocks));
  }
  if (check.requested !== undefined || impact) {
    const current = await previewDigest(published, changes, impact);
    const confirmed = check.confirmed ?? check.requested;
    if (current !== confirmed)
      throw new Refused(
        409,
        confirmed === undefined
          ? "This removes things, so it needs a confirmation of its preview first. Review what this removes and confirm it."
          : impact
            ? "What this removes changed since it was reviewed. Review the new preview and confirm again."
            : "Inherited entries or inflection rules changed since this request was made, so it now publishes something else. Review the new preview and approve again.",
      );
  }
  const cleanup = toEntities(edited)
    .filter((e) => e.kind !== "project" && impact !== null && inRemoved(impact.removed, entityScope(e)))
    .map((e): Change => ({ id: "", ref: entityRef(e), scope: entityScope(e), before: e, after: null, by: me.email, at: "" }));
  const after = applyChanges(edited, cleanup);
  const created = nextReleases(releases, planReleases(published, after, [...changes, ...cleanup]), { note, by: me.email, at: "" });
  const allReleases = [...releases, ...created];
  const removedSources = Object.values(after.projects).flatMap((project) =>
    (published.projects[project.id]?.sources ?? [])
      .filter((old) => !project.sources.some((s) => s.id === old.id))
      .map((old) => `${project.id}/${old.id}`),
  );
  const deletedProjects = changes
    .filter((c) => c.after === null && c.before?.kind === "project")
    .map((c) => c.ref.slice("project:".length));
  return {
    entities: toEntities(after),
    releases: created.map(({ at: _at, ...r }) => r),
    files: Object.fromEntries(
      created.map((r) => [
        `${r.project}/${r.source}`,
        [
          JSON.stringify(buildBundle(after, allReleases, r.project, r.source, r.number)),
          JSON.stringify(buildDefaultLocales(after, r.project, r.source, r.number)),
        ],
      ]),
    ),
    raised: raisedReviews(published, after),
    retired: [...removedSources, ...deletedProjects.flatMap((p) => (published.projects[p]?.sources ?? []).map((s) => `${p}/${s.id}`))],
    impact,
    names: created.length > 0 ? created.map((r) => releaseLabel(after, r)).join(", ") : plural(changes.length, "change"),
    closed: (impact?.closes ?? []).map((r) => ({
      id: r.id,
      detail: `Everything it asked to change was inside ${impact?.removed.map((x) => removalLabel(published, x)).join(", ")}, which this publish removed.`,
    })),
  };
}

/** The changes a service account's request makes of `items`, or a `Refused`. `allowed` says whether it may draft in a layer. */
export async function wholeRecord(
  db: SqlDatabase,
  by: string,
  items: { ref: string; after: Entity | null }[],
  allowed: (scope: Scope, retired: RetiredSource[]) => boolean,
): Promise<Change[]> {
  const [published, retired] = await Promise.all([loadWorkspace(db), loadRetiredSources(db)]);
  const entities = new Map(toEntities(published).map((e) => [entityRef(e), e]));
  let pending: Change[] = [];
  for (const { ref, after } of items) {
    const before = entities.get(ref) ?? null;
    const subject = after ?? before ?? pending.find((d) => d.ref === ref)?.after;
    const change: Change | null = subject ? { id: "", ref, scope: entityScope(subject), before, after, by, at: "" } : null;
    if (!change || !changeScopes(change).every((s) => allowed(s, retired)))
      throw new Refused(403, `This service account can't draft ${ref}`);
    if (before && after && scopeKey(entityScope(before)) !== scopeKey(entityScope(after)))
      throw new Refused(400, "An entry can't move to another layer; delete it and add it there");
    pending = recordChange(pending, change);
  }
  const view = applyChanges(published, pending);
  for (const { after } of items) {
    const problem = !after ? null : after.kind === "project" ? reusedId(after.value, retired) : missingScope(view, after.value.scope);
    if (problem) throw new Refused(400, problem);
    if (after?.kind === "marker" && duplicateMarker(view, after.value))
      throw new Refused(400, "This layer already turns that entry on or off. Reset it there first.");
  }
  if (pending.length === 0) throw new Refused(400, "Nothing to request: every item matches what's published");
  return pending;
}
