import {
  GLOSSARY_ENTRY_FLAGS,
  type DoNotTranslateEntry,
  type GlossaryEntryFlags,
  type PreferredTranslation,
  entryFlag,
} from "@cloudflare/polystella-core";
import type { Change } from "./changes.js";
import { effectiveDnt, effectiveRules, effectiveTerms } from "./merge.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  DEFAULT_SOURCE,
  type DntEntry,
  type Project,
  SHARED,
  sourceLocales,
  type Term,
  translationsOf,
  type Workspace,
} from "./model.js";

/** Only the flags that differ from what an unset flag means, so entries without any stay plain strings. */
function changedFlags(entry: DntEntry | Term): GlossaryEntryFlags {
  const changed: GlossaryEntryFlags = {};
  for (const flag of GLOSSARY_ENTRY_FLAGS) {
    const value = entry[flag];
    // The default is read with the flag unset, because `warnOnly`'s default follows `inflections`.
    if (value !== undefined && value !== entryFlag({ ...entry, [flag]: undefined }, flag)) changed[flag] = value;
  }
  return changed;
}

function preferredTranslation(term: Term): PreferredTranslation {
  const [first, ...others] = translationsOf(term);
  const flags = changedFlags(term);
  if (others.length === 0 && Object.keys(flags).length === 0) return first;
  return { translation: others.length === 0 ? first : [first, ...others], ...flags };
}

export interface BundleStyleRule {
  category: string;
  instruction: string;
  when?: { terms: string[] } | { pattern: string };
}

/** What the model sees for one project and locale. */
export interface LocaleGlossary {
  doNotTranslate: DoNotTranslateEntry[];
  preferredTranslations: Record<string, PreferredTranslation>;
  styleRules: BundleStyleRule[];
}

// The bundle shape polystella-core's `parseGlossaryBundle` reads; tests/releases.test.ts parses one with it.
export interface GlossaryBundle {
  project: string;
  source: string;
  release: number;
  locales: Record<string, { version: string } & LocaleGlossary>;
}

export interface Release {
  project: string;
  /** The content source whose bundle this release published. */
  source: string;
  /** Counts up per source within its project. */
  number: number;
  /** Locales whose glossary changed. Empty when only READMEs changed. */
  locales: string[];
  /** Locales the source stopped serving in this release. Empty for releases published before this was recorded. */
  dropped: string[];
  note: string;
  by: string;
  /** ISO 8601. */
  at: string;
}

const ofSource = (releases: Release[], project: string, source: string): Release[] =>
  releases.filter((r) => r.project === project && r.source === source);

export const latestRelease = (releases: Release[], project: string, source: string): number =>
  Math.max(0, ...ofSource(releases, project, source).map((r) => r.number));

/** Each language counts its own changes per source, so its bundle version moves only when its glossary does. */
export const localeVersion = (releases: Release[], project: string, source: string, locale: string, upToRelease = Infinity): number =>
  ofSource(releases, project, source).filter((r) => r.number <= upToRelease && r.locales.includes(locale)).length;

export function localeGlossary(ws: Workspace, project: string, locale: string, source = DEFAULT_SOURCE): LocaleGlossary {
  const view = { project, source, locale };
  return {
    doNotTranslate: effectiveDnt(ws.dnt, ws.terms, view, ws.projects, ws.markers)
      .filter((d) => !d.beatenBy)
      .map(({ entry }): DoNotTranslateEntry => {
        const flags = changedFlags(entry);
        return Object.keys(flags).length === 0 ? entry.term : { term: entry.term, ...flags };
      }),
    preferredTranslations: Object.fromEntries(
      effectiveTerms(ws.terms, view, ws.projects, ws.markers).map(({ term }) => [term.source, preferredTranslation(term)]),
    ),
    styleRules: effectiveRules(ws.rules, view, ws.projects, ws.markers).map(({ rule }) => ({
      category: rule.category,
      instruction: rule.instruction,
      ...(rule.send === "contains" ? { when: { terms: rule.terms } } : rule.send === "matches" ? { when: { pattern: rule.pattern } } : {}),
    })),
  };
}

/**
 * The single-request bundle one content source fetches, as of `release`.
 * `ws` must be the state published in that release.
 */
export function buildBundle(ws: Workspace, releases: Release[], project: string, source: string, release: number): GlossaryBundle {
  const config = ws.projects[project];
  const locales = config ? sourceLocales(config, source) : [];
  return {
    project,
    source,
    release,
    locales: Object.fromEntries(
      locales.map((locale) => [
        locale,
        { version: String(localeVersion(releases, project, source, locale, release)), ...localeGlossary(ws, project, locale, source) },
      ]),
    ),
  };
}

export interface SourceChange {
  project: string;
  source: string;
  /** Locales whose glossary changes, including ones the source starts or stops using. */
  locales: string[];
}

/**
 * Content sources whose glossary output changes when `before` becomes `after`, with the locales that change,
 * including sources and projects that are deleted. `only` limits it to one source id.
 */
export function changedSources(before: Workspace, after: Workspace, only?: string | undefined): SourceChange[] {
  const projects = [...new Set([...Object.keys(before.projects), ...Object.keys(after.projects)])];
  return projects.flatMap((project) => {
    const used = (ws: Workspace, source: string): string[] => {
      const config = ws.projects[project];
      return config?.sources.some((s) => s.id === source) ? sourceLocales(config, source) : [];
    };
    const ids = [before, after].flatMap((ws) => ws.projects[project]?.sources.map((s) => s.id) ?? []);
    return [...new Set(ids)].flatMap((source) => {
      if (only !== undefined && source !== only) return [];
      const [previous, current] = [used(before, source), used(after, source)];
      const glossary = (ws: Workspace, locale: string) => JSON.stringify(localeGlossary(ws, project, locale, source));
      const locales = [...new Set([...current, ...previous])].filter(
        (locale) => !previous.includes(locale) || !current.includes(locale) || glossary(before, locale) !== glossary(after, locale),
      );
      return locales.length > 0 ? [{ project, source, locales }] : [];
    });
  });
}

/** "Bookshop · Help center", or just "Bookshop" for a project with one source. */
export function sourceLabel(project: Project, source: string): string {
  const name = project.sources.find((s) => s.id === source)?.name ?? source;
  // A deleted source keeps its releases, so it must stay distinguishable from the one left.
  const named = project.sources.length > 1 || !project.sources.some((s) => s.id === source);
  return named ? `${project.name} · ${name}` : project.name;
}

/** `sourceLabel` and the release number, as the activity feed and publish dialog name a release. */
export const releaseLabel = (ws: Workspace, r: Pick<Release, "project" | "source" | "number">): string => {
  const project = ws.projects[r.project];
  return `${project ? sourceLabel(project, r.source) : `${r.project}/${r.source}`} ${r.number}`;
};

export interface ReleasePlan {
  project: string;
  source: string;
  locales: string[];
  dropped: string[];
}

const usedLocales = (ws: Workspace, project: string, source: string): string[] => {
  const config = ws.projects[project];
  return config ? sourceLocales(config, source) : [];
};

/**
 * Which content sources get a release when `changes` turn `before` into `after`. A locale counts only when
 * the source's glossary really changes, so an edit hidden by an override moves nothing.
 */
export function planReleases(before: Workspace, after: Workspace, changes: Change[]): ReleasePlan[] {
  const changed = changedSources(before, after);
  return Object.values(after.projects).flatMap((project) =>
    project.sources.flatMap(({ id: source }): ReleasePlan[] => {
      const current = usedLocales(after, project.id, source);
      const previous = usedLocales(before, project.id, source);
      // A locale the source drops moves no version; `dropped` releases it.
      const locales = (changed.find((c) => c.project === project.id && c.source === source)?.locales ?? []).filter((l) =>
        current.includes(l),
      );
      const readmeChanged = changes.some(
        (c) =>
          (c.before ?? c.after)?.kind === "readme" &&
          (c.scope.project === SHARED || c.scope.project === project.id) &&
          (c.scope.source === ALL_SOURCES || c.scope.source === source) &&
          (c.scope.locale === ALL_LOCALES || current.includes(c.scope.locale)),
      );
      const dropped = previous.filter((l) => !current.includes(l));
      return locales.length > 0 || readmeChanged || dropped.length > 0 ? [{ project: project.id, source, locales, dropped }] : [];
    }),
  );
}

export const nextReleases = (releases: Release[], plans: ReleasePlan[], meta: Pick<Release, "note" | "by" | "at">): Release[] =>
  plans.map((p) => ({
    project: p.project,
    source: p.source,
    number: latestRelease(releases, p.project, p.source) + 1,
    locales: p.locales,
    dropped: p.dropped,
    ...meta,
  }));
