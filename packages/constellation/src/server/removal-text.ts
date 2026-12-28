import { type RemovedScope, removalLabel } from "../deletions.js";
import { grantLabel, personName, scopeLabel, titleOf } from "../labels.js";
import { type Project, SHARED, type Workspace } from "../model.js";
import { type ModelCatalog, modelSettingsSummary, modelViews } from "../models.js";
import { sourceLabel } from "../releases.js";
import type { RequestSummary } from "../requests.js";
import type { RemovalImpact, RemovalState } from "./removal.js";

/** One kind of loss: a count people read first, then a few names. */
export interface ImpactLine {
  tone: "danger" | "warning" | "neutral";
  text: string;
  items: string[];
  /** Names left out of `items`. */
  more: number;
}

/** How many names a line lists. */
export const NAMES_SHOWN = 8;

const line = (tone: ImpactLine["tone"], text: string, names: string[] = [], total = names.length): ImpactLine => {
  const items = names.slice(0, NAMES_SHOWN);
  return { tone, text, items, more: total - items.length };
};
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

export const requestLabel = (people: Pick<RemovalState, "people" | "serviceAccounts">, r: RequestSummary): string =>
  `${personName(people, r.by)}'s request${r.note ? ` “${r.note}”` : ""} from ${r.at.slice(0, 10)}`;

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

/** Locales `removed` takes away that no project in `after` uses any more. */
export const unusedLocales = (published: Record<string, Project>, after: Record<string, Project>, removed: RemovedScope[]): string[] =>
  [...new Set(removed.flatMap((r) => (r.locale === "*" ? (published[r.project]?.locales ?? []) : [r.locale])))].filter(
    (l) => !Object.values(after).some((p) => p.locales.includes(l)),
  );

export interface RemovalNames {
  /** With every project; the lists aren't used. */
  published: Workspace;
  after: Workspace;
  /** The first of the removed entries, as people read them. */
  entries: string[];
  unused: string[];
  /** Shared entries for `unused` locales. */
  hidden: number;
  models: ModelCatalog | null;
}

/** What a publish removes, most serious first. */
export function impactLines(
  state: RemovalState,
  impact: RemovalImpact,
  { published, after, entries: named, unused, hidden, models }: RemovalNames,
): ImpactLine[] {
  const { projects } = published;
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
      ? line("danger", `Deletes ${count(entries.length, "published entry", "published entries")}`, named, entries.length)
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
        modelSettings.map((r) => `${scopeLabel(r.scope, projects)} · ${modelSettingsSummary(models, r.settings) || "Inherits everything"}`),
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
  if (hidden > 0) {
    const one = hidden === 1;
    lines.push(
      line(
        "neutral",
        `${count(hidden, "shared entry", "shared entries")} for ${unused.join(", ")} ${one ? "stays" : "stay"} stored, but the editor hides ${one ? "it" : "them"} while no project uses ${unused.length === 1 ? "that locale" : "those locales"}`,
      ),
    );
  }
  const sharedSettings = state.modelSettings.filter((r) => r.scope.project === SHARED && unused.includes(r.scope.locale));
  const views = sharedSettings.length > 0 ? modelViews(after) : [];
  // Content's own language counts even when no project lists it.
  const read = sharedSettings.filter((r) => views.some((view) => view.locale === r.scope.locale));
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
