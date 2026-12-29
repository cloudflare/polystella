import {
  type ApprovalRequest,
  type Change,
  type Entity,
  applyChanges,
  canPublishChange,
  changeScopes,
  entityScope,
  findConflicts,
  toEntities,
} from "../changes.js";
import { impactKey, projectRemovals, removedScopes, touchesRemoved } from "../deletions.js";
import { digestLines, digestOf, viewDiffs } from "../digest.js";
import { scopeLabel, titleOf } from "../labels.js";
import { ALL_LOCALES, ALL_SOURCES, type Person, type Project, SHARED, type Scope, canPublish, scopeKey } from "../model.js";
import type { ModelCatalog } from "../models.js";
import type { GlossaryLine } from "../preview.js";
import type { ReleasePlan } from "../releases.js";
import { sha256 } from "../sha256.js";
import { loadChanged, projectParts, releasePart } from "./project-parts.js";
import { wordsOf } from "./drafts.js";
import { type RemovalImpact, impactIn, loadRemovalState } from "./removal.js";
import { type ImpactLine, NAMES_SHOWN, discardedBy, impactLines, removalTitle, requestLabel, unusedLocales } from "./removal-text.js";
import type { SqlDatabase } from "./sql.js";
import {
  type PlacedEntry,
  type SeenDraft,
  lastReleases,
  loadEntries,
  loadProject,
  loadProjects,
  loadRetiredSources,
  workspaceOf,
} from "./store.js";

/** What a publish removes, in words. */
export interface RemovalPreview {
  title: string;
  lines: ImpactLine[];
  /** Requests that have to be withdrawn or sent back first. */
  blockedBy: string[];
  /** Layers it removes something from that the person asking can't publish. */
  needs: string[];
  /** Who can publish it. */
  who: string[];
}

/** What publishing does to one content source. */
export interface SourcePreview {
  project: string;
  source: string;
  /** The project's name, plus the source's when the project has more than one. */
  name: string;
  release: { number: number; locales: string[]; dropped: string[] } | null;
  /** Each locale whose glossary changes. The numbers are places in `lines`. */
  diffs: { locale: string; removed: number[]; added: number[] }[];
  /** The publish deletes this source, or its whole project. */
  deleted: boolean;
  /** The source's own settings change, such as its format. That alone makes no release. */
  settings: boolean;
}

export interface SourcesPreview {
  sources: SourcePreview[];
  /** Every line of `diffs` once, because one shared entry can change every source. */
  lines: GlossaryLine[];
  /** Projects these changes could reach but don't change. Every other project without a row isn't reached at all. */
  unchanged: { project: string; name: string }[];
  /** Refs that someone published over since they were drafted. */
  conflicts: string[];
}

export interface DraftsPreview extends SourcesPreview {
  /** What this person can publish now, or null. `sources` is about these, or about `request` without them. */
  publish: { drafts: SeenDraft[]; removes: RemovalPreview | null; fingerprint: string } | null;
  /** What has to go to a publisher, or null. `needs` names the layers this person can't publish. */
  request: { drafts: SeenDraft[]; removes: RemovalPreview | null; needs: string[] } | null;
  /** Drafts, picked or not, that a picked removal discards. */
  discarded: { why: string; refs: string[] }[];
  /** The first few titles of the picked drafts a removal doesn't discard, for the release note. */
  titles: string[];
}

export interface RequestPreview extends SourcesPreview {
  removes: RemovalPreview | null;
  /** What approving has to confirm. */
  confirm: string;
  /** It does something else than when it was asked for. */
  moved: boolean;
}

const TITLES_IN_NOTE = 5;

export interface PreviewContext {
  db: SqlDatabase;
  me: Person;
  isAdmin: (email: string) => boolean;
  models: ModelCatalog | null;
}

/**
 * What a publish checks before it writes: that nobody published since the preview, and that these are the drafts it showed
 * and everything they remove. `sequence` comes first and in the open, so a publish can tell which of the two changed.
 * Entries change only in a publish, which takes a new number, so the glossary itself needs no second look.
 * The discarded drafts count with their versions too: `impactKey` has only their ids and times, which a new text can keep.
 */
export async function publishFingerprint(sequence: number, drafts: SeenDraft[], impact: RemovalImpact | null): Promise<string> {
  const versionsOf = (some: SeenDraft[]) => some.map((d) => `${d.ref}\n${d.version}`).sort();
  const removes = impact && [impactKey(impact), versionsOf(impact.drafts)];
  return `${sequence}.${await sha256(JSON.stringify([versionsOf(drafts), removes]))}`;
}

const projectOf = (e: Entity | null): Project | undefined => (e?.kind === "project" ? e.value : undefined);
const removedBy = (c: Change) => projectRemovals(projectOf(c.before), projectOf(c.after));

/** Reads what `changes` touch once, then says what any of them do, alone or together. */
async function look({ db, me, isAdmin, models }: PreviewContext, changes: Change[], asked: { approving?: string; replaces?: string } = {}) {
  const [changed, retired] = await Promise.all([loadChanged(db, changes), loadRetiredSources(db)]);
  const published = workspaceOf(changed);
  const removed = [...changes.flatMap(removedBy), ...removedScopes(published, applyChanges(published, changes))];
  const loaded = removed.length > 0 ? await loadRemovalState(db, removed, isAdmin) : null;
  const state = loaded && { ...loaded, drafts: loaded.drafts.filter((d) => d.ref !== asked.replaces) };
  const impactOf = (some: Change[]): RemovalImpact | null => state && impactIn(published, state, some, asked.approving);
  const layersOf = (some: Change[], impact: RemovalImpact | null): Scope[] => [
    ...new Map([...some.flatMap(changeScopes), ...(impact?.requires ?? [])].map((s) => [scopeKey(s), s])).values(),
  ];
  /** The ones among `scopes` this person can't publish. */
  const uncovered = (scopes: Scope[]): string[] => [
    ...new Set(scopes.filter((s) => !canPublish(me.grants, s, retired)).map((s) => scopeLabel(s, published.projects))),
  ];

  async function removes(some: Change[]): Promise<RemovalPreview | null> {
    const impact = impactOf(some);
    if (!impact || !state) return null;
    const first = impact.entries.slice(0, NAMES_SHOWN).map((e) => e.ref);
    const [entries, projects] = await Promise.all([
      loadEntries(db, "WHERE ref IN (SELECT value FROM json_each(?))", [JSON.stringify(first)]),
      loadProjects(db),
    ]);
    const before = { ...workspaceOf([]), projects };
    const after = applyChanges(before, some);
    const unused = unusedLocales(projects, after.projects, impact.removed);
    const sharedLayers = unused.map((locale) => scopeKey({ project: SHARED, source: ALL_SOURCES, locale }));
    const shared =
      unused.length === 0 ? [] : await loadEntries(db, "WHERE layer IN (SELECT value FROM json_each(?))", [JSON.stringify(sharedLayers)]);
    const hidden = toEntities(applyChanges(workspaceOf(shared), some)).filter((e) => sharedLayers.includes(scopeKey(entityScope(e))));
    const layers = layersOf(some, impact);
    return {
      title: removalTitle(published, impact.removed),
      lines: impactLines(state, impact, {
        published: before,
        after,
        entries: first.flatMap((ref) => {
          const entity = entries.find((e) => e.ref === ref)?.entity;
          return entity ? [`${titleOf(entity)} · ${scopeLabel(entityScope(entity), projects)}`] : [];
        }),
        unused,
        hidden: hidden.length,
        models,
      }),
      blockedBy: impact.blocks.map((r) => requestLabel(state, r)),
      needs: uncovered(impact.requires),
      who: state.people
        .filter((p) => p.admin || layers.every((s) => canPublish(p.grants, s, retired)))
        .map((p) => (p.admin ? `${p.name} (admin)` : p.name)),
    };
  }
  const conflicts = (some: Change[]): string[] => findConflicts(published, some).map((c) => c.ref);
  return { changed, retired, published, drafts: state?.drafts ?? [], impactOf, layersOf, uncovered, removes, conflicts };
}

/** What publishing `changes` does to each content source, reading one project after another. `digest` collects what an approval confirms. */
async function sourcesOf(
  db: SqlDatabase,
  changes: Change[],
  changed: PlacedEntry[],
  impact: RemovalImpact | null,
  digest?: string[],
): Promise<Omit<SourcesPreview, "conflicts">> {
  const parts = await projectParts(db, changes, changed);
  const places = new Map<string, number>();
  const lines: GlossaryLine[] = [];
  const placeOf = (line: GlossaryLine): number => {
    const key = JSON.stringify(line);
    const place = places.get(key) ?? lines.push(line) - 1;
    places.set(key, place);
    return place;
  };
  const rows: (Omit<SourcePreview, "release"> & { plan: ReleasePlan | undefined })[] = [];
  const unchanged: SourcesPreview["unchanged"] = [];
  for (const project of parts.projects) {
    const part = await parts.read(project);
    const [was, now] = [part.before.projects[project], part.after.projects[project]];
    const config = now ?? was;
    if (!config) continue;
    const diffs = viewDiffs(part.before, part.after);
    digest?.push(...digestLines(diffs));
    const { plans } = releasePart(part, changes, impact?.removed ?? []);
    // A source can come, go or change its settings without changing any glossary line, but its row still matters.
    if (plans.length === 0 && diffs.length === 0 && now && JSON.stringify(now.sources) === JSON.stringify(was?.sources)) {
      unchanged.push({ project, name: now.name });
      continue;
    }
    const sources = [...(now?.sources ?? []), ...(was?.sources ?? []).filter((s) => !now?.sources.some((n) => n.id === s.id))];
    for (const source of sources) {
      const old = was?.sources.find((s) => s.id === source.id);
      rows.push({
        project,
        source: source.id,
        name: sources.length > 1 ? `${config.name} · ${source.name}` : config.name,
        plan: plans.find((p) => p.source === source.id),
        diffs: diffs
          .filter((d) => d.source === source.id)
          .map((d) => ({ locale: d.locale, removed: d.removed.map(placeOf), added: d.added.map(placeOf) })),
        deleted: !now?.sources.some((s) => s.id === source.id),
        settings: old !== undefined && JSON.stringify(old) !== JSON.stringify(source),
      });
    }
  }
  const last = await lastReleases(
    db,
    rows.flatMap((r) => (r.plan ? [r.project] : [])),
  );
  return {
    sources: rows.map(({ plan, ...row }) => ({
      ...row,
      release: plan ? { number: last(row) + 1, locales: plan.locales, dropped: plan.dropped } : null,
    })),
    lines,
    unchanged,
  };
}

/**
 * What publishing `drafts` does, how much of it this person can publish, and what has to be approved. `sequence` is the last
 * publish, read before the drafts were, and `versions` has theirs.
 */
export async function previewDrafts(
  context: PreviewContext,
  sequence: number,
  drafts: Change[],
  versions: SeenDraft[],
): Promise<DraftsPreview> {
  const { me } = context;
  const seen = await look(context, drafts);
  const { retired, impactOf, uncovered } = seen;
  const removals = new Map(drafts.map((d) => [d, removedBy(d)] as const).filter(([, removed]) => removed.length > 0));
  const removing = [...removals];
  const discarded = new Map<string, string[]>();
  for (const d of seen.drafts) {
    const by = removing.find(([r, removed]) => r.ref !== d.ref && touchesRemoved(removed, d));
    const scope = by?.[1].find((r) => touchesRemoved([r], d));
    if (!scope) continue;
    const why = discardedBy(seen.published, scope);
    const refs = discarded.get(why) ?? [];
    refs.push(d.ref);
    discarded.set(why, refs);
  }
  const gone = new Set([...discarded.values()].flat());
  const chosen = drafts.filter((d) => !gone.has(d.ref));
  const covers = (impact: RemovalImpact | null): boolean => uncovered(impact?.requires ?? []).length === 0;
  let direct = chosen.filter((d) => canPublishChange(me.grants, d, retired) && (!removals.has(d) || covers(impactOf([d]))));
  // Together, removals can close a request that neither closes alone, which the publish checks as a whole.
  if (!covers(impactOf(direct.filter((d) => removals.has(d))))) direct = direct.filter((d) => !removals.has(d));
  const publishing = new Set(direct);
  const rest = chosen.filter((d) => !publishing.has(d));
  const previewed = direct.length > 0 ? direct : chosen;
  const named = (some: Change[]): SeenDraft[] => {
    const refs = new Set(some.map((d) => d.ref));
    return versions.filter((v) => refs.has(v.ref));
  };
  return {
    publish:
      direct.length === 0
        ? null
        : {
            drafts: named(direct),
            removes: await seen.removes(direct),
            fingerprint: await publishFingerprint(sequence, named(direct), impactOf(direct)),
          },
    request:
      rest.length === 0
        ? null
        : { drafts: named(rest), removes: await seen.removes(rest), needs: uncovered(seen.layersOf(rest, impactOf(rest))) },
    discarded: [...discarded].map(([why, refs]) => ({ why, refs })),
    titles: (await wordsOf(context.db, chosen.slice(0, TITLES_IN_NOTE))).map((w) => w.title),
    conflicts: seen.conflicts(chosen),
    ...(await sourcesOf(context.db, previewed, seen.changed, impactOf(previewed))),
  };
}

/** What approving `request` does now. */
export async function previewRequest(context: PreviewContext, { id, changes, preview }: ApprovalRequest): Promise<RequestPreview> {
  const seen = await look(context, changes, { approving: id });
  const impact = seen.impactOf(changes);
  const digest: string[] = [];
  const sources = await sourcesOf(context.db, changes, seen.changed, impact, digest);
  const confirm = await digestOf(digest, impact);
  return { ...sources, conflicts: seen.conflicts(changes), removes: await seen.removes(changes), confirm, moved: confirm !== preview };
}

/** What publishing project `id` as `after` (null deletes it) would remove, or null when that's nothing published. */
export async function previewProject(context: PreviewContext, id: string, after: Project | null): Promise<RemovalPreview | null> {
  const before = await loadProject(context.db, id);
  if (!before || projectRemovals(before, after ?? undefined).length === 0) return null;
  const change: Change = {
    id: "proposed",
    ref: `project:${id}`,
    scope: { project: id, source: ALL_SOURCES, locale: ALL_LOCALES },
    before: { kind: "project", value: before },
    after: after && { kind: "project", value: after },
    by: context.me.email,
    at: "",
  };
  // Saving it replaces the project's current draft.
  return (await look(context, [change], { replaces: change.ref })).removes([change]);
}
