import { type Project, type Release, type SourceLocaleDiff, localeVersion } from "../../src/index.js";
import type { SourcesPreview } from "../../src/server/preview.js";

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

/** The server's preview as rows. It names only projects the changes could reach, so the others come from `projects`. */
export function summaryOf({ sources, lines, unchanged }: SourcesPreview, projects: Record<string, Project>): PublishSummary {
  const linesAt = (places: number[]) => places.flatMap((place) => lines[place] ?? []);
  const reached = new Set(sources.map((s) => s.project));
  const names = new Map(unchanged.map((p) => [p.project, p.name]));
  return {
    rows: sources.map((s) => ({
      ...s,
      diffs: s.diffs.map((d) => ({
        project: s.project,
        source: s.source,
        locale: d.locale,
        removed: linesAt(d.removed),
        added: linesAt(d.added),
      })),
    })),
    unchanged: Object.values(projects).flatMap((p) => (reached.has(p.id) ? [] : [names.get(p.id) ?? p.name])),
  };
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
