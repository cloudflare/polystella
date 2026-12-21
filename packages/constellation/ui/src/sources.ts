import { ALL_SOURCES, type Change, type ContentSource, type Project, type Workspace, sourceLocales } from "../../src/index.js";
import { ID } from "../../src/server/parse.js";

/** Why `id` can't name a new source in `project`, or undefined when it can. `retired` are the project's deleted source ids. */
export function sourceIdError(id: string, project: Project, retired: string[]): string | undefined {
  if (id === "") return undefined;
  if (!ID.test(id)) return "Use up to 100 letters, digits, - and _.";
  if (id === ALL_SOURCES) return `“${ALL_SOURCES}” is reserved for the layers every source shares.`;
  if (project.sources.some((s) => s.id === id)) return "A source with this id already exists.";
  if (retired.includes(id)) return "A deleted source used this id, so it can't be used again.";
  return undefined;
}

/** Whether a source, or any source for ALL_SOURCES, publishes a locale. */
export const usesLocale = (project: Project, source: string, locale: string): boolean =>
  project.sources.some((s) => (source === ALL_SOURCES || s.id === source) && sourceLocales(project, s.id).includes(locale));

/** Sources with chosen locales keep only the ones the project still has. */
export const trimSources = (sources: ContentSource[], locales: string[]): ContentSource[] =>
  sources.map((s) => (s.locales ? { ...s, locales: s.locales.filter((l) => locales.includes(l)) } : s));

/** How many pending changes sit in one source's layers. */
export const draftsIn = (drafts: Change[], project: string, source: string): number =>
  drafts.filter((d) => d.scope.project === project && d.scope.source === source).length;

/** Whether to offer the Source picker: with several sources, or while a lone source's own layers still hold entries. */
export const showsSources = (ws: Workspace, project: Project): boolean =>
  project.sources.length > 1 || project.sources.some((s) => entriesIn(ws, project.id, s.id) > 0);

/** How many rules, Do not translate entries, terms, READMEs and on or off markers live in one source's layers. */
export const entriesIn = (ws: Workspace, project: string, source: string): number =>
  [...ws.rules, ...ws.dnt, ...ws.terms, ...ws.readmes, ...ws.markers].filter(
    (e) => e.scope.project === project && e.scope.source === source,
  ).length;
