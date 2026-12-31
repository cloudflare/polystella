import { ALL_LOCALES, ALL_SOURCES, type Project, SHARED, type Scope, sourceLocales } from "./model.js";

/**
 * Which part of a layer isn't there, or null when the layer can have entries. `projects` can hold a project more than once, as
 * published and as drafted: what either has counts. The server answers 404 for a layer with a missing part and nothing left in it.
 */
export function missingPart({ project, source, locale }: Scope, projects: Project[]): "project" | "source" | "locale" | null {
  const own = project === SHARED ? projects : projects.filter((p) => p.id === project);
  if (project !== SHARED && own.length === 0) return "project";
  const withSource = source === ALL_SOURCES ? own : own.filter((p) => p.sources.some((s) => s.id === source));
  if (source !== ALL_SOURCES && withSource.length === 0) return "source";
  if (locale === ALL_LOCALES) return null;
  const isUsed = withSource.some((p) => (source === ALL_SOURCES ? p.locales : sourceLocales(p, source)).includes(locale));
  return isUsed ? null : "locale";
}
