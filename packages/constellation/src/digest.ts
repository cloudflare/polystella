import type { Change } from "./changes.js";
import { compareText } from "./collate.js";
import { type DeletionImpact, impactKey } from "./deletions.js";
import { type Workspace, sourceLocales } from "./model.js";
import type { GlossaryLine, SourceLocaleDiff } from "./preview.js";
import { type InflectionLine, type LocaleGlossary, localeGlossary, matchingRuleLines } from "./releases.js";
import { sha256 } from "./sha256.js";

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
  compareText(a.project, b.project) || compareText(a.source, b.source) || compareText(a.locale, b.locale);

/** What turning `before` into `after` does to the views of the projects `reaches` picks, only those that change. */
export function viewDiffs(before: Workspace, after: Workspace, reaches: (project: string) => boolean = () => true): SourceLocaleDiff[] {
  const views = new Map<string, Pick<SourceLocaleDiff, "project" | "source" | "locale">>();
  for (const ws of [before, after]) {
    for (const project of Object.values(ws.projects).filter((p) => reaches(p.id))) {
      for (const { id: source } of project.sources) {
        for (const locale of sourceLocales(project, source))
          views.set(JSON.stringify([project.id, source, locale]), { project: project.id, source, locale });
      }
    }
  }
  const ruled = new Set([...before.inflections, ...after.inflections].map((r) => r.language));
  const diffs: SourceLocaleDiff[] = [];
  for (const { project, source, locale } of views.values()) {
    const was = glossaryLines(before, project, source, locale, ruled);
    const now = glossaryLines(after, project, source, locale, ruled);
    const wasKeys = new Set(was.map((l) => JSON.stringify(l)));
    const nowKeys = new Set(now.map((l) => JSON.stringify(l)));
    const removed = was.filter((l) => !nowKeys.has(JSON.stringify(l)));
    const added = now.filter((l) => !wasKeys.has(JSON.stringify(l)));
    if (removed.length > 0 || added.length > 0) diffs.push({ project, source, locale, removed, added });
  }
  return diffs.sort(byView);
}

/** A fingerprint's part for some views. Views worked out apart, one project after another, make the same fingerprint as together. */
export const digestLines = (diffs: SourceLocaleDiff[]): string[] => {
  const lines = (list: GlossaryLine[]) => list.map((l) => JSON.stringify(l)).sort();
  return diffs.map((d) => JSON.stringify([d.project, d.source, d.locale, lines(d.removed), lines(d.added)]));
};

/** The fingerprint of `lines` and `impact`. Requests store it, so another formula would need every waiting one confirmed again. */
export function digestOf(lines: string[], impact: DeletionImpact | DeletionImpact<Pick<Change, "ref" | "scope">> | null): Promise<string> {
  const canonical = [...lines].sort();
  return sha256(JSON.stringify(impact ? [canonical, impactKey(impact)] : canonical));
}
