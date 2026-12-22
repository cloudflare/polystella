import type { DoNotTranslateEntry, PreferredTranslation } from "@cloudflare/polystella-core";
import { type Change, applyChanges, changeScopes } from "./changes.js";
import { type DeletionImpact, impactKey } from "./deletions.js";
import { SHARED, type Workspace, sourceLocales } from "./model.js";
import { type BundleStyleRule, type InflectionLine, type LocaleGlossary, matchingRuleLines, localeGlossary } from "./releases.js";
import { sha256 } from "./sha256.js";

/** One entry of a locale glossary, as the model sees it. */
export type GlossaryLine =
  | { list: "doNotTranslate"; entry: DoNotTranslateEntry }
  | { list: "preferredTranslations"; source: string; entry: PreferredTranslation }
  | { list: "styleRules"; entry: BundleStyleRule }
  | { list: "inflectionRules"; rule: InflectionLine };

/** What one content source's glossary gains and loses in one locale. */
export interface SourceLocaleDiff {
  project: string;
  source: string;
  locale: string;
  removed: GlossaryLine[];
  added: GlossaryLine[];
}

const linesOf = (g: LocaleGlossary, rules: InflectionLine[]): GlossaryLine[] => [
  ...g.doNotTranslate.map((entry): GlossaryLine => ({ list: "doNotTranslate", entry })),
  ...Object.entries(g.preferredTranslations).map(([source, entry]): GlossaryLine => ({ list: "preferredTranslations", source, entry })),
  ...g.styleRules.map((entry): GlossaryLine => ({ list: "styleRules", entry })),
  ...rules.map((rule): GlossaryLine => ({ list: "inflectionRules", rule })),
];

function glossaryLines(ws: Workspace, project: string, source: string, locale: string, ruled: ReadonlySet<string>): GlossaryLine[] {
  const config = ws.projects[project];
  if (!config || !sourceLocales(config, source).includes(locale)) return [];
  const glossary = localeGlossary(ws, project, locale, source);
  return linesOf(glossary, matchingRuleLines(ws, project, locale, source, glossary, ruled));
}

const byView = (a: SourceLocaleDiff, b: SourceLocaleDiff): number =>
  a.project.localeCompare(b.project) || a.source.localeCompare(b.source) || a.locale.localeCompare(b.locale);

/** Projects whose views `changes` can reach: all of them once a change sits in the shared layers. */
const reachable = (changes: Change[]): ((project: string) => boolean) => {
  const named = new Set(changes.flatMap(changeScopes).map((s) => s.project));
  return named.has(SHARED) ? () => true : (project) => named.has(project);
};

/**
 * What publishing `changes` over `published` does to every content source's effective glossary, locale by locale.
 * Only views that change are listed. A deleted source or locale loses all its lines; a new one gains them.
 */
// shortcut: reordering style rules alone shows no lines; list order changes if reviewers need to see them.
export function previewChanges(published: Workspace, changes: Change[]): SourceLocaleDiff[] {
  const after = applyChanges(published, changes);
  const reaches = reachable(changes);
  const views = new Map<string, Pick<SourceLocaleDiff, "project" | "source" | "locale">>();
  for (const ws of [published, after]) {
    for (const project of Object.values(ws.projects).filter((p) => reaches(p.id))) {
      for (const { id: source } of project.sources) {
        for (const locale of sourceLocales(project, source))
          views.set(JSON.stringify([project.id, source, locale]), { project: project.id, source, locale });
      }
    }
  }
  const ruled = new Set([...published.inflections, ...after.inflections].map((r) => r.language));
  const diffs: SourceLocaleDiff[] = [];
  for (const { project, source, locale } of views.values()) {
    const before = glossaryLines(published, project, source, locale, ruled);
    const now = glossaryLines(after, project, source, locale, ruled);
    const beforeKeys = new Set(before.map((l) => JSON.stringify(l)));
    const nowKeys = new Set(now.map((l) => JSON.stringify(l)));
    const removed = before.filter((l) => !nowKeys.has(JSON.stringify(l)));
    const added = now.filter((l) => !beforeKeys.has(JSON.stringify(l)));
    if (removed.length > 0 || added.length > 0) diffs.push({ project, source, locale, removed, added });
  }
  return diffs.sort(byView);
}

/**
 * A fingerprint of `previewChanges` and of what a removal deletes, closes and stops (`deletionImpact`), so a publish
 * or an approval can tell whether that changed since someone confirmed it. Without an impact it's the glossary
 * part alone. Sorted by code unit, not `localeCompare`, so a browser in any language computes the server's value.
 */
export function previewDigest(published: Workspace, changes: Change[], impact: DeletionImpact | null = null): Promise<string> {
  const lines = (list: GlossaryLine[]) => list.map((l) => JSON.stringify(l)).sort();
  const canonical = previewChanges(published, changes)
    .map((d) => JSON.stringify([d.project, d.source, d.locale, lines(d.removed), lines(d.added)]))
    .sort();
  return sha256(JSON.stringify(impact ? [canonical, impactKey(impact)] : canonical));
}
