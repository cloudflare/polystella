import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Change,
  type DeletionImpact,
  type Project,
  type Release,
  type RemovedScope,
  SHARED,
  type Scope,
  type Workspace,
  applyChanges,
  canPublish,
  canPublishChange,
  changeScopes,
  deletionImpact,
  entityScope,
  latestRelease,
  modelSettingsSummary,
  planReleases,
  previewChanges,
  projectRemovals,
  removalLabel,
  scopeKey,
  sourceLabel,
  touchesRemoved,
} from "../src/index.js";
import { grantLabel, personName, scopeLabel, titleOf } from "../src/labels.js";
import type { ConstellationState } from "../src/server/index.js";
import type { Draft } from "../ui/src/ticks.js";
import { requestsCanName } from "../ui/src/models.js";
import type { PublishSummary, SourceRow } from "../ui/src/summary.js";

// The referee for previews: how the app worked everything out while it held every entry and draft. It doesn't use the
// server's own code for reading and summing up, but both build on the same core, such as `deletionImpact`: a mistake in there
// needs a test of its own. Don't make it faster, and don't use it in the app.

/** One kind of loss: a count people read first, then a few names behind an expander. */
export interface ImpactLine {
  tone: "danger" | "warning" | "neutral";
  text: string;
  items: string[];
  /** Names left out of `items`. */
  more: number;
}

const SHOWN = 8;
const line = (tone: ImpactLine["tone"], text: string, all: string[] = []): ImpactLine => ({
  tone,
  text,
  items: all.slice(0, SHOWN),
  more: Math.max(0, all.length - SHOWN),
});
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const requestLabel = (state: ConstellationState, r: ConstellationState["requests"][number]): string =>
  `${personName(state, r.by)}'s request${r.note ? ` “${r.note}”` : ""} from ${r.at.slice(0, 10)}`;

/** "Discarded by deleting the source Shop · Mobile app", or "… by removing de-DE from Shop". */
export const discardedBy = (published: Workspace, r: RemovedScope): string =>
  `Discarded by ${r.locale === "*" ? "deleting" : "removing"} ${removalLabel(published, r)}`;

/** "Delete the source Shop · Mobile app", or "Remove de-DE from Shop, remove ja-JP from Shop". */
export function removalTitle(published: Workspace, removed: RemovedScope[]): string {
  const text = removed.map((r) => `${r.locale === "*" ? "delete" : "remove"} ${removalLabel(published, r)}`).join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function staysText(published: Workspace, r: RemovedScope): string {
  const name = published.projects[r.project]?.name ?? r.project;
  const keeps =
    r.source === "*" && r.locale === "*"
      ? `release history and shared entries; the id ${r.project} can't be used again`
      : r.locale === "*"
        ? `release history, shared entries, ${name}'s own entries and its other sources; the id ${r.source} can't be used again in ${name}`
        : r.source === "*"
          ? `release history, shared ${r.locale} entries and other projects; adding ${r.locale} back later starts empty`
          : `release history, ${name}'s own ${r.locale} entries and its other sources; adding ${r.locale} back later starts empty`;
  return `${r.locale === "*" ? "Deleting" : "Removing"} ${removalLabel(published, r)} keeps ${keeps}.`;
}

/** What publishing `changes` removes, in the words of the preview, most serious first. */
export function impactLines(state: ConstellationState, changes: Change[], impact: DeletionImpact): ImpactLine[] {
  const published = state.workspace;
  const projects = published.projects;
  const lines: ImpactLine[] = [];
  const { blocks, entries, drafts, closes, reviews, modelSettings, pins, grants } = impact;
  if (blocks.length > 0) {
    const one = blocks.length === 1;
    lines.push(
      line(
        "danger",
        `Blocked by ${count(blocks.length, "pending request")} that also ${one ? "changes" : "change"} things outside it. Withdraw ${one ? "it" : "them"}, or ask for changes, first.`,
        blocks.map((r) => requestLabel(state, r)),
      ),
    );
  }
  lines.push(
    entries.length > 0
      ? line(
          "danger",
          `Deletes ${count(entries.length, "published entry", "published entries")}`,
          entries.map((e) => `${titleOf(e)} · ${scopeLabel(entityScope(e), projects)}`),
        )
      : line("neutral", "Deletes no published entries"),
  );
  if (drafts.length > 0) {
    const titles = drafts.map((d) => {
      const subject = d.after ?? d.before;
      return `${subject ? titleOf(subject) : d.ref} · ${personName(state, d.by)}`;
    });
    lines.push(line("warning", `Discards ${count(drafts.length, "draft")}`, titles));
  }
  if (closes.length > 0) {
    lines.push(
      line(
        "warning",
        `Closes ${count(closes.length, "pending request")} entirely inside it, saying why`,
        closes.map((r) => requestLabel(state, r)),
      ),
    );
  }
  if (reviews.length > 0) lines.push(line("neutral", `Clears ${count(reviews.length, "review flag")}`));
  if (modelSettings.length > 0) {
    lines.push(
      line(
        "danger",
        `Deletes the model settings of ${count(modelSettings.length, "layer")}`,
        modelSettings.map(
          (r) => `${scopeLabel(r.scope, projects)} · ${modelSettingsSummary(state.models, r.settings) || "Inherits everything"}`,
        ),
      ),
    );
  }
  for (const p of pins) {
    const project = projects[p.project];
    const name = project ? sourceLabel(project, p.source) : `${p.project}/${p.source}`;
    lines.push(
      p.gone
        ? line("neutral", `${name}'s pin on release ${p.pin} goes with it`)
        : line(
            "warning",
            `${name} stays pinned to release ${p.pin}, which keeps serving ${p.locales.join(", ")} until someone moves the pin`,
          ),
    );
  }
  if (grants.length > 0) {
    // A deleted project's or source's id never comes back, so only grants a locale removal stopped can work again.
    const reusable = grants.some(
      ({ grant: g }) =>
        !impact.removed.some((r) => r.locale === "*" && r.project === g.project && (r.source === "*" || r.source === g.source)),
    );
    lines.push(
      line(
        "neutral",
        `${count(grants.length, "grant")} ${grants.length === 1 ? "covers" : "cover"} nothing once this is published. ${grants.length === 1 ? "It stays" : "They stay"} stored${reusable ? "; a locale's grants work again if it's added back" : ""}.`,
        grants.map((g) => `${personName(state, g.holder)}: ${grantLabel(g.grant, projects)}`),
      ),
    );
  }
  const after = applyChanges(published, changes);
  const unused = [...new Set(impact.removed.flatMap((r) => (r.locale === "*" ? (projects[r.project]?.locales ?? []) : [r.locale])))].filter(
    (l) => !Object.values(after.projects).some((p) => p.locales.includes(l)),
  );
  const hidden = [...after.rules, ...after.dnt, ...after.terms, ...after.readmes, ...after.markers].filter(
    (e) => e.scope.project === SHARED && unused.includes(e.scope.locale),
  );
  if (hidden.length > 0) {
    const one = hidden.length === 1;
    lines.push(
      line(
        "neutral",
        `${count(hidden.length, "shared entry", "shared entries")} for ${unused.join(", ")} ${one ? "stays" : "stay"} stored, but the editor hides ${one ? "it" : "them"} while no project uses ${unused.length === 1 ? "that locale" : "those locales"}`,
      ),
    );
  }
  const sharedSettings = state.modelSettings.filter((r) => r.scope.project === SHARED && unused.includes(r.scope.locale));
  const read = sharedSettings.filter((r) => requestsCanName(after, r.scope.locale));
  if (read.length > 0) {
    const locales = read.map((r) => r.scope.locale).join(", ");
    lines.push(
      line(
        "neutral",
        `Model settings for ${read.map((r) => scopeLabel(r.scope, projects)).join(", ")} stay stored and still apply to translations into ${locales}, because some content is written in ${read.length === 1 ? "it" : "them"}`,
      ),
    );
  }
  const idle = sharedSettings.filter((r) => !read.includes(r));
  if (idle.length > 0) {
    lines.push(
      line(
        "neutral",
        `Model settings for ${idle.map((r) => scopeLabel(r.scope, projects)).join(", ")} stay stored, but apply nowhere while no project uses ${idle.length === 1 ? "that locale" : "those locales"}`,
      ),
    );
  }
  return [...lines, ...impact.removed.map((r) => line("neutral", staysText(published, r)))];
}

/** Layers among `scopes` that `grants` can't publish, as people read them. */
export const uncoveredLayers = (state: ConstellationState, grants: ConstellationState["me"]["grants"], scopes: Scope[]): string[] => [
  ...new Set(scopes.filter((s) => !canPublish(grants, s, state.retiredSources)).map((s) => scopeLabel(s, state.workspace.projects))),
];

/** Every layer publishing `changes` writes or removes: their own, the removed entries' and the closed requests' changes'. */
export const layersOf = (changes: Change[], impact: DeletionImpact | null): Scope[] => [
  ...new Map([...changes.flatMap(changeScopes), ...(impact?.requires ?? [])].map((s) => [scopeKey(s), s])).values(),
];

/** Who can publish `changes` with what they remove: admins, and people whose grants cover every layer. */
export function whoCanPublish(state: ConstellationState, changes: Change[], impact: DeletionImpact | null): string[] {
  const layers = layersOf(changes, impact);
  return state.people
    .filter((p) => p.admin || layers.every((s) => canPublish(p.grants, s, state.retiredSources)))
    .map((p) => (p.admin ? `${p.name} (admin)` : p.name));
}

export interface PublishPlan {
  /** Ticked drafts the dialog sends. */
  chosen: Draft[];
  direct: Draft[];
  needsApproval: Draft[];
  /** Drafts a ticked removal discards, with why. They can't be ticked, aren't sent and stay drafts until it publishes. */
  discarded: Map<string, string>;
  /** What publishing `direct` removes. */
  impact: DeletionImpact | null;
  /** What `needsApproval` removes once approved. */
  requestImpact: DeletionImpact | null;
}

/** What the publish dialog sends for the drafts in `ticked`, and what that removes. */
export function publishPlan(state: ConstellationState, ticked: ReadonlySet<string>): PublishPlan {
  const { me, workspace: published, retiredSources: retired } = state;
  const removals = state.drafts.flatMap((c) => {
    const before = c.before?.kind === "project" ? c.before.value : undefined;
    const removed = ticked.has(c.ref) ? projectRemovals(before, c.after?.kind === "project" ? c.after.value : undefined) : [];
    return removed.length > 0 ? [{ change: c, removed }] : [];
  });
  const discarded = new Map<string, string>();
  for (const d of state.drafts) {
    const by = removals.find((r) => r.change !== d && touchesRemoved(r.removed, d));
    const scope = by?.removed.find((r) => touchesRemoved([r], d));
    if (scope) discarded.set(d.ref, discardedBy(published, scope));
  }
  const chosen = state.drafts.filter((c) => ticked.has(c.ref) && !discarded.has(c.ref));
  const isRemoval = (c: Change) => removals.some((r) => r.change === c);
  const mayPublish = (c: Change) =>
    canPublishChange(me.grants, c, retired) &&
    (!isRemoval(c) || uncoveredLayers(state, me.grants, deletionImpact(state, [c])?.requires ?? []).length === 0);
  let direct = chosen.filter(mayPublish);
  // Together, removals can close a request that neither closes alone, which the server checks as a whole.
  const together = deletionImpact(state, direct.filter(isRemoval));
  if (together && uncoveredLayers(state, me.grants, together.requires).length > 0) direct = direct.filter((c) => !isRemoval(c));
  const needsApproval = chosen.filter((c) => !direct.includes(c));
  return {
    chosen,
    direct,
    needsApproval,
    discarded,
    impact: deletionImpact(state, direct),
    requestImpact: deletionImpact(state, needsApproval),
  };
}

/** The change saving `next` as project `id` would draft, and what publishing it removes; null when it removes nothing published. */
export function proposedRemoval(
  state: ConstellationState,
  id: string,
  next: Project | null,
): { change: Change; impact: DeletionImpact } | null {
  const before = state.workspace.projects[id];
  if (!before || projectRemovals(before, next ?? undefined).length === 0) return null;
  const change: Change = {
    id: "proposed",
    ref: `project:${id}`,
    scope: { project: id, source: ALL_SOURCES, locale: ALL_LOCALES },
    before: { kind: "project", value: before },
    after: next && { kind: "project", value: next },
    by: state.me.email,
    at: "",
  };
  // The saved draft replaces this project's current one.
  const impact = deletionImpact({ ...state, drafts: state.drafts.filter((d) => d.ref !== change.ref) }, [change]);
  return impact && { change, impact };
}

/** One row per content source of every project the changes reach, so a publisher sees each source's outcome first. */
export function summarizeSources(published: Workspace, changes: Change[], releases: Release[]): PublishSummary {
  const after = applyChanges(published, changes);
  const diffs = previewChanges(published, changes);
  const plans = planReleases(published, after, changes);
  const projects = [...new Set([...Object.keys(published.projects), ...Object.keys(after.projects)])];
  const rows: SourceRow[] = [];
  const unchanged: string[] = [];
  for (const id of projects) {
    const now = after.projects[id];
    const before = published.projects[id];
    const config = now ?? before;
    if (!config) continue;
    // A source can come, go or change its settings without changing any glossary line, but its row still matters.
    const sameSources = JSON.stringify(now?.sources) === JSON.stringify(before?.sources);
    if (!plans.some((p) => p.project === id) && !diffs.some((d) => d.project === id) && now && sameSources) {
      unchanged.push(now.name);
      continue;
    }
    const sources = [...(now?.sources ?? []), ...(before?.sources ?? []).filter((s) => !now?.sources.some((n) => n.id === s.id))];
    for (const source of sources) {
      const old = before?.sources.find((s) => s.id === source.id);
      const plan = plans.find((p) => p.project === id && p.source === source.id);
      rows.push({
        project: id,
        source: source.id,
        name: sources.length > 1 ? `${config.name} · ${source.name}` : config.name,
        diffs: diffs.filter((d) => d.project === id && d.source === source.id),
        release:
          plan && now
            ? {
                number: latestRelease(releases, id, source.id) + 1,
                locales: plan.locales,
                dropped: plan.dropped,
              }
            : null,
        deleted: !now?.sources.some((s) => s.id === source.id),
        settings: old !== undefined && JSON.stringify(old) !== JSON.stringify(source),
      });
    }
  }
  return { rows, unchanged };
}
