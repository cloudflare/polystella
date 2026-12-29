import {
  DEFAULT_GLOSSARY_INFLECTION_RULES,
  GLOSSARY_ENTRY_FLAGS,
  type DoNotTranslateEntry,
  type GlossaryEntryFlags,
  type GlossaryInflectionRules,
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
  glossaryInflectionRules,
  languageOf,
  requestLocales,
  sourceLocaleOf,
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
  /** Rules for the content source's source language and its locales' languages; left out when there are none. */
  inflectionRules?: GlossaryInflectionRules;
}

/** One inflection rule a locale's matching uses: a set list's, or PolyStella's built-in one for a list left unset. */
export type InflectionLine = { language: string } & ({ suffix: [string, string] } | { words: string[] });

/** The languages whose rules a source's locale matches with: the content source's source language and the locale's own. */
function matchingLanguages(ws: Workspace, project: string, locale: string, source: string): string[] {
  const config = ws.projects[project];
  // Without a source locale the host may write in any language the source's bundle ships rules for.
  const sourceLocale = config && sourceLocaleOf(config, source);
  const sourceLanguages = sourceLocale ? [sourceLocale] : config ? sourceLocales(config, source) : [];
  return [...new Set([...sourceLanguages, locale].map(languageOf))].filter((l) => l !== "");
}

/**
 * The inflection rules that can change how `glossary` matches, one line each: none unless an entry has inflections on,
 * since only those entries use the rules. Releases and previews compare these lines between two workspaces, passing
 * `ruled` from both: a language without stored rules on either side matches with PolyStella's built-in ones whatever
 * the bundle says, so it adds no lines.
 */
export function matchingRuleLines(
  ws: Workspace,
  project: string,
  locale: string,
  source: string,
  glossary: LocaleGlossary,
  ruled: ReadonlySet<string>,
): InflectionLine[] {
  const inflected =
    glossary.doNotTranslate.some((e) => entryFlag(e, "inflections")) ||
    Object.values(glossary.preferredTranslations).some((e) => entryFlag(e, "inflections"));
  if (!inflected) return [];
  const languages = matchingLanguages(ws, project, locale, source).filter((language) => ruled.has(language));
  const lines = languages.flatMap((language): InflectionLine[] => {
    const rules = ws.inflections.find((r) => r.language === language);
    // The built-in lists count as rules too, so replacing one shows (and moves) exactly what changes.
    const builtIn = Object.hasOwn(DEFAULT_GLOSSARY_INFLECTION_RULES, language) ? DEFAULT_GLOSSARY_INFLECTION_RULES[language] : undefined;
    const suffixes = rules?.suffixes ?? builtIn?.suffixes ?? [];
    const words = rules?.words ?? builtIn?.words ?? [];
    return [
      ...suffixes.map(([ending, replacement]): InflectionLine => ({ language, suffix: [ending, replacement] })),
      ...words.map((group): InflectionLine => ({ language, words: [...new Set(group)].sort() })),
    ];
  });
  // Order and repeats don't change what matches, so they must move no version.
  const byKey = new Map(lines.map((line) => [JSON.stringify(line), line]));
  return [...byKey.keys()].sort().map((key) => byKey.get(key) as InflectionLine);
}

export interface Release {
  project: string;
  /** The content source whose bundle this release published. */
  source: string;
  /** Counts up per source within its project. */
  number: number;
  /** Locales of its bundle whose glossary changed. Empty when only READMEs or its `DefaultLocales` changed. */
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

function bundleOf(
  ws: Workspace,
  { project, source, release }: Pick<GlossaryBundle, "project" | "source" | "release">,
  locales: string[],
  versionOf: (locale: string) => string,
): GlossaryBundle {
  const languages = new Set(locales.flatMap((locale) => matchingLanguages(ws, project, locale, source)));
  const rules = ws.inflections.filter((r) => languages.has(r.language)).sort((a, b) => (a.language < b.language ? -1 : 1));
  return {
    project,
    source,
    release,
    ...(rules.length === 0 ? {} : { inflectionRules: glossaryInflectionRules(rules) }),
    locales: Object.fromEntries(
      locales.map((locale) => [locale, { version: versionOf(locale), ...localeGlossary(ws, project, locale, source) }]),
    ),
  };
}

/**
 * The single-request bundle one content source fetches, as of `release`.
 * `ws` must be the state published in that release.
 */
export function buildBundle(ws: Workspace, releases: Release[], project: string, source: string, release: number): GlossaryBundle {
  const config = ws.projects[project];
  return bundleOf(ws, { project, source, release }, config ? sourceLocales(config, source) : [], (locale) =>
    String(localeVersion(releases, project, source, locale, release)),
  );
}

/** What a release stores beside its bundle for translation requests, in the bundle's shape. */
export interface DefaultLocales extends GlossaryBundle {
  /** The locale the content source was written in when it was published, which decides whether its preferred translations fit a text. */
  sourceLocale?: string | undefined;
}

/**
 * The glossaries of the locales a source's content and its project's are written in, when its bundle doesn't have them. They
 * hold no preferred translations: those are written from these languages, not into them.
 */
export function buildDefaultLocales(ws: Workspace, project: string, source: string, release: number): DefaultLocales {
  const config = ws.projects[project];
  const used = config ? sourceLocales(config, source) : [];
  const locales = config ? requestLocales(config, source).filter((locale) => !used.includes(locale)) : [];
  return {
    ...bundleOf({ ...ws, terms: [] }, { project, source, release }, locales, () => String(release)),
    sourceLocale: config && sourceLocaleOf(config, source),
  };
}

/** Where a release's `DefaultLocales` are stored, from its bundle's key. */
export const defaultLocalesKey = (snapshot: string): string => snapshot.replace(/\.json$/, ".default.json");

export interface SourceChange {
  project: string;
  source: string;
  /** Locales whose glossary or matching rules change, including ones the source starts or stops using. */
  locales: string[];
}

/**
 * Content sources whose glossary output changes when `before` becomes `after`, with the locales that change,
 * including sources and projects that are deleted. `only` limits it to one source id.
 */
export function changedSources(before: Workspace, after: Workspace, only?: string | undefined): SourceChange[] {
  const ruled = new Set([...before.inflections, ...after.inflections].map((r) => r.language));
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
      const glossary = (ws: Workspace, locale: string) => {
        const terms = localeGlossary(ws, project, locale, source);
        return JSON.stringify([terms, matchingRuleLines(ws, project, locale, source, terms, ruled)]);
      };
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
export const releaseLabel = (ws: Pick<Workspace, "projects">, r: Pick<Release, "project" | "source" | "number">): string => {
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
 * the source's glossary really changes, so an edit hidden by an override moves nothing. A change to its `DefaultLocales`
 * alone gets a release that moves no locale.
 */
export function planReleases(before: Workspace, after: Workspace, changes: Change[]): ReleasePlan[] {
  const changed = changedSources(before, after);
  const ruled = new Set([...before.inflections, ...after.inflections].map((r) => r.language));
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
      const existed = before.projects[project.id]?.sources.some((s) => s.id === source) === true;
      // A new source without locales or rules has nothing to serve yet, so its bundle stays a 404.
      const serves =
        existed ||
        Object.values(buildDefaultLocales(after, project.id, source, 0).locales).some(
          (g) => g.styleRules.length > 0 || g.doNotTranslate.length > 0,
        );
      const defaults = (ws: Workspace): string => {
        const { sourceLocale, locales } = buildDefaultLocales(ws, project.id, source, 0);
        // As for the bundle's locales, inflection rules count only where an entry uses them.
        const rules = Object.entries(locales).map(([locale, g]) => matchingRuleLines(ws, project.id, locale, source, g, ruled));
        return JSON.stringify([sourceLocale, locales, rules]);
      };
      return locales.length > 0 || dropped.length > 0 || readmeChanged || (serves && defaults(before) !== defaults(after))
        ? [{ project: project.id, source, locales, dropped }]
        : [];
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
