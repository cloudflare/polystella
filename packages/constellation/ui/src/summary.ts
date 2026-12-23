import {
  type Change,
  type Release,
  type SourceLocaleDiff,
  type Workspace,
  applyChanges,
  latestRelease,
  localeVersion,
  planReleases,
  previewChanges,
} from "../../src/index.js";

/** What publishing does to one content source. */
export interface SourceRow {
  project: string;
  source: string;
  /** The project's name, plus the source's when the project has more than one. */
  name: string;
  /** Locales whose effective glossary changes, with what each gains and loses. */
  diffs: SourceLocaleDiff[];
  /** The release this source's bundle gets: locales whose version moves, and locales it stops carrying. */
  release: { number: number; locales: string[]; dropped: string[] } | null;
  /** The publish deletes this source, or its whole project. */
  deleted: boolean;
  /** The source's own settings change, such as its format. That alone makes no release. */
  settings: boolean;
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

/**
 * Why a release moves no locale of its bundle: a README changed, or something only translation requests use, which is the
 * source locale or the rules for translating into it.
 */
const NO_LOCALE_MOVES = "README or source locale only";

/** The one-line outcome a source row leads with. */
export function outcome(row: SourceRow): string {
  if (row.deleted) return "Deleted, with its entries";
  const locales = row.diffs.map((d) => d.locale);
  if (row.release) {
    const { locales: moved, dropped } = row.release;
    const what = [...(moved.length > 0 ? [`${moved.join(", ")} change`] : []), ...(dropped.length > 0 ? [dropsText(dropped)] : [])];
    return `Gets release ${row.release.number}: ${what.length > 0 ? what.join("; ") : NO_LOCALE_MOVES}`;
  }
  if (row.settings && locales.length === 0) return "Settings only, no new release";
  return locales.length === 0 ? "Unchanged" : `${locales.join(", ")} change`;
}

const dropsText = (dropped: string[]): string => `drops ${dropped.join(", ")}`;

/** The release list's Languages lines: each changed locale's new version, then what it dropped, as the publish dialog says it. */
export function releaseLanguages(releases: Release[], r: Release): string[] {
  const lines = r.locales.map((l) => `${l} → v${localeVersion(releases, r.project, r.source, l, r.number)}`);
  if (r.dropped.length > 0) lines.push(dropsText(r.dropped));
  return lines.length > 0 ? lines : [`None (${NO_LOCALE_MOVES})`];
}
