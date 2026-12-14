import type { Change } from "./changes.js";
import { effectiveDnt, effectiveRules, effectiveTerms } from "./merge.js";
import { ALL_LOCALES, type DntEntry, PLURALS_BY_DEFAULT, SHARED, type Term, type Workspace } from "./model.js";

/** Only flags that differ from PolyStella's defaults, so entries without any stay plain strings. */
export interface EntryFlags {
  matchCase?: true;
  plurals?: boolean;
}
export type DoNotTranslateEntry = string | ({ term: string } & EntryFlags);
export type PreferredTranslation = string | ({ translation: string } & EntryFlags);

function flagsOf(entry: DntEntry | Term): EntryFlags | undefined {
  const byDefault = "source" in entry ? PLURALS_BY_DEFAULT.term : PLURALS_BY_DEFAULT.dnt;
  const plurals = entry.plurals !== undefined && entry.plurals !== byDefault;
  if (!entry.matchCase && !plurals) return undefined;
  return { ...(entry.matchCase ? { matchCase: true } : {}), ...(plurals ? { plurals: !byDefault } : {}) };
}

export interface BundleStyleRule {
  category: string;
  instruction: string;
  when?: { terms: string[] } | { pattern: string };
}

/** What the model sees for one site and locale. */
export interface LocaleGlossary {
  doNotTranslate: DoNotTranslateEntry[];
  preferredTranslations: Record<string, PreferredTranslation>;
  styleRules: BundleStyleRule[];
}

// Mirrors polystella-core's GlossaryBundle without depending on it; tests/releases.test.ts parses a bundle with core.
export interface GlossaryBundle {
  site: string;
  release: number;
  locales: Record<string, { version: string } & LocaleGlossary>;
}

export interface Release {
  site: string;
  /** Counts up per site. */
  number: number;
  /** Locales whose glossary changed. Empty when only READMEs changed. */
  locales: string[];
  note: string;
  by: string;
  /** ISO 8601. */
  at: string;
}

export const latestRelease = (releases: Release[], site: string): number =>
  Math.max(0, ...releases.filter((r) => r.site === site).map((r) => r.number));

/** Each language counts its own changes per site, so its bundle version moves only when its glossary does. */
export const localeVersion = (releases: Release[], site: string, locale: string, upToRelease = Infinity): number =>
  releases.filter((r) => r.site === site && r.number <= upToRelease && r.locales.includes(locale)).length;

export function localeGlossary(ws: Workspace, site: string, locale: string): LocaleGlossary {
  const view = { site, locale };
  return {
    doNotTranslate: effectiveDnt(ws.dnt, ws.terms, view, ws.sites)
      .filter((d) => !d.removedBy && !d.beatenBy)
      .map(({ entry }) => {
        const flags = flagsOf(entry);
        return flags ? { term: entry.term, ...flags } : entry.term;
      }),
    preferredTranslations: Object.fromEntries(
      effectiveTerms(ws.terms, view, ws.sites).map(({ term }) => {
        const flags = flagsOf(term);
        return [term.source, flags ? { translation: term.translation, ...flags } : term.translation];
      }),
    ),
    styleRules: effectiveRules(ws.rules, view, ws.sites).map(({ rule }) => ({
      category: rule.category,
      instruction: rule.instruction,
      ...(rule.send === "contains" ? { when: { terms: rule.terms } } : rule.send === "matches" ? { when: { pattern: rule.pattern } } : {}),
    })),
  };
}

/** The single-request bundle a site fetches, as of `release`. `ws` must be the state published in that release. */
export function buildBundle(ws: Workspace, releases: Release[], site: string, release: number): GlossaryBundle {
  const locales = ws.sites[site]?.locales ?? [];
  return {
    site,
    release,
    locales: Object.fromEntries(
      locales.map((locale) => [
        locale,
        { version: String(localeVersion(releases, site, locale, release)), ...localeGlossary(ws, site, locale) },
      ]),
    ),
  };
}

export interface ReleasePlan {
  site: string;
  locales: string[];
}

/**
 * Which sites get a release when `changes` turn `before` into `after`. A locale counts only when
 * its glossary really changes, so an edit hidden by a site override moves nothing.
 */
export function planReleases(before: Workspace, after: Workspace, changes: Change[]): ReleasePlan[] {
  const plans: ReleasePlan[] = [];
  for (const site of Object.values(after.sites)) {
    const previous = before.sites[site.id];
    const locales = site.locales.filter(
      (locale) =>
        !previous?.locales.includes(locale) ||
        JSON.stringify(localeGlossary(before, site.id, locale)) !== JSON.stringify(localeGlossary(after, site.id, locale)),
    );
    const readmeChanged = changes.some(
      (c) =>
        (c.before ?? c.after)?.kind === "readme" &&
        (c.scope.site === SHARED || c.scope.site === site.id) &&
        (c.scope.locale === ALL_LOCALES || site.locales.includes(c.scope.locale)),
    );
    const localeRemoved = previous?.locales.some((l) => !site.locales.includes(l)) ?? false;
    if (locales.length > 0 || readmeChanged || localeRemoved) plans.push({ site: site.id, locales });
  }
  return plans;
}

export const nextReleases = (releases: Release[], plans: ReleasePlan[], meta: Pick<Release, "note" | "by" | "at">): Release[] =>
  plans.map((p) => ({ site: p.site, number: latestRelease(releases, p.site) + 1, locales: p.locales, ...meta }));
