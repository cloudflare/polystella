import type { Entity } from "./changes.js";
import {
  ALL_LOCALES,
  ALL_SOURCES,
  type Person,
  type Project,
  type PublishGrant,
  SHARED,
  type Scope,
  type ServiceAccount,
  serviceAccountLabel,
  serviceAccountRef,
} from "./model.js";

type Projects = Record<string, Project>;

/** A person's name, or a service account's label, for whoever `by` names. */
export const personName = (s: { people: Person[]; serviceAccounts: ServiceAccount[] }, by: string): string => {
  const account = s.serviceAccounts.find((a) => serviceAccountRef(a.id) === by);
  return account ? serviceAccountLabel(account) : (s.people.find((p) => p.email === by)?.name ?? by);
};

export const projectName = (projects: Projects, id: string): string => projects[id]?.name ?? id;

export const sourceName = (projects: Projects, project: string, id: string): string =>
  projects[project]?.sources.find((s) => s.id === id)?.name ?? id;

export function scopeLabel(s: Scope, projects: Projects): string {
  if (s.project === SHARED) return s.locale === ALL_LOCALES ? "Global" : `Shared · ${s.locale}`;
  const source = s.source === ALL_SOURCES ? "" : ` · ${sourceName(projects, s.project, s.source)}`;
  return `${projectName(projects, s.project)}${source} · ${s.locale === ALL_LOCALES ? "all locales" : s.locale}`;
}

export function grantLabel(g: PublishGrant, projects: Projects): string {
  // Stored grants without a valid source cover nothing, so they mustn't read like the wildcards below.
  if (typeof g.source !== "string" || g.source === ALL_SOURCES) {
    const who = g.project === "*" ? "All projects" : g.project === SHARED ? "Shared" : projectName(projects, g.project);
    return `${who} · no valid source`;
  }
  if (g.project === "*" && g.locale === "*") return "Everything";
  if (g.project === "*") return `All projects · ${g.locale === ALL_LOCALES ? "all locales" : g.locale}`;
  const where =
    g.source === "*"
      ? projectName(projects, g.project)
      : `${projectName(projects, g.project)} · ${sourceName(projects, g.project, g.source)}`;
  if (g.locale === "*") return g.project === SHARED ? "Shared, every locale" : `${where}, every locale`;
  return scopeLabel({ ...g, source: g.source === "*" ? ALL_SOURCES : g.source }, projects);
}

const languageNames = new Intl.DisplayNames(["en"], { type: "language" });

export function languageName(tag: string): string {
  try {
    return languageNames.of(tag) ?? tag;
  } catch {
    return tag;
  }
}

export function readmeFile(s: Scope): string {
  const base = s.locale === ALL_LOCALES ? "README.md" : `README.${s.locale}.md`;
  if (s.project === SHARED) return base;
  return s.source === ALL_SOURCES ? `projects/${s.project}/${base}` : `projects/${s.project}/sources/${s.source}/${base}`;
}

export const titleOf = (e: Entity): string =>
  e.kind === "rule"
    ? e.value.category
    : e.kind === "dnt"
      ? e.value.term
      : e.kind === "term"
        ? e.value.source
        : e.kind === "readme"
          ? readmeFile(e.value.scope)
          : e.kind === "marker"
            ? e.value.key
            : e.kind === "inflection"
              ? languageName(e.value.language)
              : e.value.name;
