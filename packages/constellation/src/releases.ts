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
  release: number;
  locales: Record<string, { version: string } & LocaleGlossary>;
}

export interface Release {
  project: string;
  /** Counts up per project. */
  number: number;
  /** Locales whose glossary changed. Empty when only READMEs changed. */
  locales: string[];
  note: string;
  by: string;
  /** ISO 8601. */
  at: string;
}

export const latestRelease = (releases: Release[], project: string): number =>
  Math.max(0, ...releases.filter((r) => r.project === project).map((r) => r.number));

/** Each language counts its own changes per project, so its bundle version moves only when its glossary does. */
export const localeVersion = (releases: Release[], project: string, locale: string, upToRelease = Infinity): number =>
  releases.filter((r) => r.project === project && r.number <= upToRelease && r.locales.includes(locale)).length;

export function localeGlossary(ws: Workspace, project: string, locale: string, source = DEFAULT_SOURCE): LocaleGlossary {
  const view = { project, source, locale };
  return {
    doNotTranslate: effectiveDnt(ws.dnt, ws.terms, view, ws.projects)
      .filter((d) => !d.removedBy && !d.beatenBy)
      .map(({ entry }): DoNotTranslateEntry => {
        const flags = changedFlags(entry);
        return Object.keys(flags).length === 0 ? entry.term : { term: entry.term, ...flags };
      }),
    preferredTranslations: Object.fromEntries(
      effectiveTerms(ws.terms, view, ws.projects).map(({ term }) => [term.source, preferredTranslation(term)]),
    ),
    styleRules: effectiveRules(ws.rules, view, ws.projects).map(({ rule }) => ({
      category: rule.category,
      instruction: rule.instruction,
      ...(rule.send === "contains" ? { when: { terms: rule.terms } } : rule.send === "matches" ? { when: { pattern: rule.pattern } } : {}),
    })),
  };
}

/** The project's default-source locales: the ones its bundle carries. */
const bundleLocales = (ws: Workspace, project: string): string[] => {
  const config = ws.projects[project];
  return config ? sourceLocales(config, DEFAULT_SOURCE) : [];
};

/**
 * The single-request bundle a project fetches, as of `release`: its default source's view.
 * `ws` must be the state published in that release.
 */
export function buildBundle(ws: Workspace, releases: Release[], project: string, release: number): GlossaryBundle {
  const locales = bundleLocales(ws, project);
  return {
    project,
    release,
    locales: Object.fromEntries(
      locales.map((locale) => [
        locale,
        { version: String(localeVersion(releases, project, locale, release)), ...localeGlossary(ws, project, locale) },
      ]),
    ),
  };
}

export interface ReleasePlan {
  project: string;
  locales: string[];
}

/**
 * Which projects get a release when `changes` turn `before` into `after`. A locale counts only when
 * its glossary really changes, so an edit hidden by a project override moves nothing.
 */
export function planReleases(before: Workspace, after: Workspace, changes: Change[]): ReleasePlan[] {
  const plans: ReleasePlan[] = [];
  for (const project of Object.values(after.projects)) {
    const current = bundleLocales(after, project.id);
    const previous = bundleLocales(before, project.id);
    const locales = current.filter(
      (locale) =>
        !previous.includes(locale) ||
        JSON.stringify(localeGlossary(before, project.id, locale)) !== JSON.stringify(localeGlossary(after, project.id, locale)),
    );
    const readmeChanged = changes.some(
      (c) =>
        (c.before ?? c.after)?.kind === "readme" &&
        (c.scope.project === SHARED || c.scope.project === project.id) &&
        (c.scope.source === ALL_SOURCES || c.scope.source === DEFAULT_SOURCE) &&
        (c.scope.locale === ALL_LOCALES || current.includes(c.scope.locale)),
    );
    const localeRemoved = previous.some((l) => !current.includes(l));
    if (locales.length > 0 || readmeChanged || localeRemoved) plans.push({ project: project.id, locales });
  }
  return plans;
}

export const nextReleases = (releases: Release[], plans: ReleasePlan[], meta: Pick<Release, "note" | "by" | "at">): Release[] =>
  plans.map((p) => ({ project: p.project, number: latestRelease(releases, p.project) + 1, locales: p.locales, ...meta }));
