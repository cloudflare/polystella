import { type Change, type Entity, applyChanges, changeScopes, entityRef, entityScope, toEntities } from "./changes.js";
import {
  type Person,
  type Project,
  type PublishGrant,
  type Scope,
  type ServiceAccount,
  type SourceDelivery,
  type Workspace,
  scopeKey,
  serviceAccountRef,
  sourceLocales,
} from "./model.js";
import type { LayerModelSettings } from "./models.js";
import type { RequestSummary } from "./requests.js";
import type { ReviewFlag } from "./reviews.js";

/** Part of a project a publish removes. `source` and `locale` are an id, or "*" for every source or locale. */
export interface RemovedScope {
  project: string;
  source: string;
  locale: string;
}

/**
 * What `before` loses on its way to `after`: the whole project, sources, project locales, and locales only one
 * source drops while the project keeps them. A project that wasn't published loses nothing.
 */
export function projectRemovals(before: Project | undefined, after: Project | undefined): RemovedScope[] {
  if (!before) return [];
  const project = before.id;
  if (!after) return [{ project, source: "*", locale: "*" }];
  return [
    ...before.sources.filter((s) => !after.sources.some((a) => a.id === s.id)).map((s) => ({ project, source: s.id, locale: "*" })),
    ...before.locales.filter((l) => !after.locales.includes(l)).map((locale) => ({ project, source: "*", locale })),
    ...after.sources.flatMap((s) =>
      sourceLocales(before, s.id)
        .filter((l) => after.locales.includes(l) && !sourceLocales(after, s.id).includes(l))
        .map((locale) => ({ project, source: s.id, locale })),
    ),
  ];
}

export const removedScopes = (published: Workspace, after: Workspace): RemovedScope[] =>
  Object.values(published.projects).flatMap((p) => projectRemovals(p, after.projects[p.id]));

/** Whether `scope` lies in a removed scope. Shared layers never do; a project's own layers do once all its sources go. */
export const inRemoved = (removed: RemovedScope[], scope: Scope): boolean =>
  removed.some(
    (r) =>
      r.project === scope.project && (r.source === "*" || r.source === scope.source) && (r.locale === "*" || r.locale === scope.locale),
  );

/** A change touches the removed scope when any layer it writes lies in it. */
export const touchesRemoved = (removed: RemovedScope[], c: Change): boolean => changeScopes(c).some((s) => inRemoved(removed, s));

/** "the project Blog", "the source Blog · Mobile app", "de-DE from Blog", or "de-DE from Blog · Mobile app". */
export function removalLabel(published: Workspace, r: RemovedScope): string {
  const project = published.projects[r.project];
  const name = project?.name ?? r.project;
  const where = r.source === "*" ? name : `${name} · ${project?.sources.find((s) => s.id === r.source)?.name ?? r.source}`;
  if (r.locale !== "*") return `${r.locale} from ${where}`;
  return r.source === "*" ? `the project ${name}` : `the source ${where}`;
}

/** What a removal reads: a ConstellationState fits as it is. */
export interface DeletionState<D extends Change = Change> {
  workspace: Workspace;
  drafts: D[];
  requests: RequestSummary[];
  reviews: ReviewFlag[];
  sourceDelivery: SourceDelivery[];
  /** Admins publish everywhere, so their stored grants are left out. */
  people: (Person & { admin?: boolean | undefined })[];
  serviceAccounts: ServiceAccount[];
  modelSettings: LayerModelSettings[];
}

export interface DeletionImpact<E = Entity, D extends Change = Change> {
  removed: RemovedScope[];
  /** Published entries in the removed scope. The publish deletes them. */
  entries: E[];
  /** Drafts that touch the removed scope, apart from the changes being published. The publish discards them. */
  drafts: D[];
  /** Pending requests entirely inside the removed scope. The publish closes them with a reason. */
  closes: RequestSummary[];
  /** Pending requests partly inside it. Nothing publishes until they're withdrawn or sent back. */
  blocks: RequestSummary[];
  /** Review flags on the removed entries. */
  reviews: ReviewFlag[];
  /** Model settings stored for layers in the removed scope. The publish deletes them; shared layers' stay. */
  modelSettings: LayerModelSettings[];
  /** Pins that go with a deleted source (`gone`), or that keep serving removed `locales` until someone moves them. */
  pins: { project: string; source: string; pin: number; gone: boolean; locales: string[] }[];
  /** Grants lying entirely inside the removed scope. They stay stored but cover nothing. `holder` is an email or a service account ref. */
  grants: { holder: string; grant: PublishGrant }[];
  /** Layers the publisher needs besides the changes' own: the removed entries' and model settings', and the closed requests' changes'. */
  requires: Scope[];
}

/** One saved version of a draft: a draft keeps its id across edits and gets a new `at`, and a later draft of the same entry gets a new id. */
export const draftKey = (c: Pick<Change, "ref" | "id" | "at">): string => `${c.ref}\n${c.id}\n${c.at}`;

/** One saved version of a layer's model settings: every change gives the row a new revision. */
export const modelSettingsKey = ({ scope, revision }: LayerModelSettings): string =>
  `${scope.project}\n${scope.source}\n${scope.locale}\n${revision}`;

/**
 * Everything publishing `changes` over `state.workspace` removes, or null when it removes nothing. `approving` is the
 * request being approved, which is never one of the requests it closes or that block it. With `found`, the removed
 * entries as `toEntities` orders them, `state.workspace` needs only the changed entries and their projects.
 */
export function deletionImpact(state: DeletionState, changes: Change[], approving?: string | undefined): DeletionImpact | null;
export function deletionImpact<D extends Change>(
  state: DeletionState<D>,
  changes: Change[],
  approving: string | undefined,
  found: Pick<Change, "ref" | "scope">[],
): DeletionImpact<Pick<Change, "ref" | "scope">, D> | null;
export function deletionImpact(
  state: DeletionState,
  changes: Change[],
  approving?: string,
  found?: Pick<Change, "ref" | "scope">[],
): DeletionImpact | DeletionImpact<Pick<Change, "ref" | "scope">> | null {
  const published = state.workspace;
  const removed = removedScopes(published, applyChanges(published, changes));
  if (removed.length === 0) return null;
  const own = found ? [] : toEntities(published).filter((e) => e.kind !== "project" && inRemoved(removed, entityScope(e)));
  const entries = found ?? own.map((e) => ({ ref: entityRef(e), scope: entityScope(e) }));
  const refs = new Set(entries.map((e) => e.ref));
  const publishing = new Set(changes.map(draftKey));
  const pending = state.requests.filter((r) => r.status === "pending" && r.id !== approving && r.scopes.some((s) => inRemoved(removed, s)));
  const closes = pending.filter((r) => r.scopes.every((s) => inRemoved(removed, s)));
  const modelSettings = state.modelSettings.filter((r) => inRemoved(removed, r.scope));
  const grantInside = (g: PublishGrant) =>
    removed.some(
      (r) => g.project === r.project && (r.source === "*" || g.source === r.source) && (r.locale === "*" || g.locale === r.locale),
    );
  const requires = new Map(
    [...entries.map((e) => e.scope), ...modelSettings.map((r) => r.scope), ...closes.flatMap((r) => r.scopes)].map((s) => [scopeKey(s), s]),
  );
  const rest = {
    removed,
    drafts: state.drafts.filter((d) => !publishing.has(draftKey(d)) && touchesRemoved(removed, d)),
    closes,
    blocks: pending.filter((r) => !closes.includes(r)),
    reviews: state.reviews.filter((f) => refs.has(f.ref)),
    modelSettings,
    pins: state.sourceDelivery.flatMap((d) => {
      if (d.pin === null) return [];
      const gone = removed.some((r) => r.project === d.project && r.locale === "*" && (r.source === "*" || r.source === d.source));
      const project = published.projects[d.project];
      const locales = gone || !project ? [] : sourceLocales(project, d.source).filter((l) => inRemoved(removed, { ...d, locale: l }));
      return gone || locales.length > 0 ? [{ project: d.project, source: d.source, pin: d.pin, gone, locales }] : [];
    }),
    grants: [
      ...state.people.filter((p) => !p.admin).flatMap((p) => p.grants.filter(grantInside).map((grant) => ({ holder: p.email, grant }))),
      ...state.serviceAccounts.flatMap((a) => a.grants.filter(grantInside).map((grant) => ({ holder: serviceAccountRef(a.id), grant }))),
    ],
    requires: [...requires.values()],
  };
  return found ? { ...rest, entries: found } : { ...rest, entries: own };
}

/** What the preview digest adds for a removal: what it deletes, closes and stops, by id, sorted by code unit like the rest. */
export const impactKey = (i: DeletionImpact | DeletionImpact<Pick<Change, "ref" | "scope">>): string[][] => [
  i.removed.map((r) => `${r.project}:${r.source}:${r.locale}`).sort(),
  i.entries.map((e) => ("ref" in e ? e.ref : entityRef(e))).sort(),
  i.drafts.map(draftKey).sort(),
  i.closes.map((r) => r.id).sort(),
  i.blocks.map((r) => r.id).sort(),
  i.reviews.map((f) => `${f.ref}\n${f.at}`).sort(),
  i.pins.map((p) => JSON.stringify(p)).sort(),
  i.grants.map((g) => JSON.stringify([g.holder, g.grant])).sort(),
  i.modelSettings.map(modelSettingsKey).sort(),
];

/**
 * `project` without what `removed` takes from it: deleted sources go, and removed locales leave the project and each
 * source's own list. A source whose list would empty takes `approved`'s instead, as far as the project still has
 * those locales, or else every project locale. Null once the whole project goes.
 */
export function withoutRemoved(project: Project, removed: RemovedScope[], approved: Project | undefined): Project | null {
  const mine = removed.filter((r) => r.project === project.id);
  if (mine.some((r) => r.source === "*" && r.locale === "*")) return null;
  const locales = project.locales.filter((l) => !mine.some((r) => r.source === "*" && r.locale === l));
  const sources = project.sources
    .filter((s) => !mine.some((r) => r.source === s.id && r.locale === "*"))
    .map((s) => {
      const dropped = mine.filter((r) => r.source === s.id).map((r) => r.locale);
      // Narrowing a source that uses every project locale needs its list spelled out.
      const own = dropped.length > 0 ? sourceLocales(project, s.id) : s.locales;
      if (own === undefined) return s;
      const kept = own.filter((l) => locales.includes(l) && !dropped.includes(l));
      const fallback = approved?.sources.find((a) => a.id === s.id)?.locales?.filter((l) => locales.includes(l));
      // The key order `parseEntity` writes, so a draft that ends where it started still compares equal.
      const { id, name, locales: _own, ...settings } = s;
      return { id, name, locales: kept.length > 0 ? kept : fallback?.length ? fallback : undefined, ...settings };
    });
  return { ...project, locales, sources };
}

/**
 * A newer draft of the entity `approved` publishes, rebased onto it. A project draft also loses what the approval
 * removes, so publishing it later can't bring a removed source or locale back.
 */
export function rebaseOnto(newer: Change, approved: Change): Change {
  const projectOf = (e: Entity | null) => (e?.kind === "project" ? e.value : undefined);
  if (newer.after?.kind !== "project") return { ...newer, before: approved.after };
  const now = projectOf(approved.after);
  const kept = withoutRemoved(newer.after.value, projectRemovals(projectOf(approved.before), now), now);
  return { ...newer, before: approved.after, after: kept && { kind: "project", value: kept } };
}
