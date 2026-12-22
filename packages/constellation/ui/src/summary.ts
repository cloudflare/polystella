import {
  type Change,
  DEFAULT_SOURCE,
  type Release,
  type SourceLocaleDiff,
  type Workspace,
  applyChanges,
  latestRelease,
  planReleases,
  previewChanges,
} from "../../src/index.js";
import { bundleLocales } from "./sources";

/** What publishing does to one content source. */
export interface SourceRow {
  project: string;
  source: string;
  /** The project's name, plus the source's when the project has more than one. */
  name: string;
  /** Locales whose effective glossary changes, with what each gains and loses. */
  diffs: SourceLocaleDiff[];
  /** The bundle release this cuts: locales whose version moves, and locales the bundle stops carrying. Only the default source has a bundle. */
  release: { number: number; locales: string[]; dropped: string[] } | null;
  /** The publish deletes this source, or its whole project. */
  deleted: boolean;
}

export interface PublishSummary {
  rows: SourceRow[];
  /** Names of projects nothing happens to. */
  unchanged: string[];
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
    const plan = plans.find((p) => p.project === id);
    const sourceIds = (p: typeof now) => (p?.sources ?? []).map((s) => s.id).join("\n");
    // A source can come or go without changing any glossary line, but its row still matters.
    if (!plan && !diffs.some((d) => d.project === id) && now && sourceIds(now) === sourceIds(before)) {
      unchanged.push(now.name);
      continue;
    }
    const sources = [...(now?.sources ?? []), ...(before?.sources ?? []).filter((s) => !now?.sources.some((n) => n.id === s.id))];
    for (const source of sources) {
      rows.push({
        project: id,
        source: source.id,
        name: sources.length > 1 ? `${config.name} · ${source.name}` : config.name,
        diffs: diffs.filter((d) => d.project === id && d.source === source.id),
        release:
          plan && source.id === DEFAULT_SOURCE && now
            ? {
                number: latestRelease(releases, id) + 1,
                locales: plan.locales,
                dropped: before ? bundleLocales(before).filter((l) => !bundleLocales(now).includes(l)) : [],
              }
            : null,
        deleted: !now?.sources.some((s) => s.id === source.id),
      });
    }
  }
  return { rows, unchanged };
}

/** The one-line outcome a source row leads with. */
export function outcome(row: SourceRow): string {
  if (row.deleted) return "Deleted, with its entries";
  const locales = row.diffs.map((d) => d.locale);
  if (row.release) {
    const { locales: moved, dropped } = row.release;
    const what = [
      ...(moved.length > 0 ? [`${moved.join(", ")} change`] : []),
      ...(dropped.length > 0 ? [`drops ${dropped.join(", ")}`] : []),
    ];
    return `Gets release ${row.release.number}: ${what.length > 0 ? what.join("; ") : "README only"}`;
  }
  return locales.length === 0 ? "Unchanged" : `${locales.join(", ")} change`;
}
