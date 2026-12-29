import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  type ContentSource,
  type Credential,
  type Project,
  type PublishGrant,
  type RetiredSource,
  SHARED,
  type Scope,
  type ServiceAccount,
  type Workspace,
  accountCan,
  allLocales,
  canPublish,
  credentialActive,
  currentEntity,
  entityScope,
  hasOtherLanguage,
  isDeletedProject,
  layersFor,
  scopeKey,
  sourceLabel,
  sourceLocales,
} from "../../src/index.js";
import type { Marks } from "../../src/marks.js";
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

/** The languages of a view with all of them, in the order they're shown. */
export function localesIn(ws: Pick<Workspace, "projects">, { project, source }: Pick<Scope, "project" | "source">): string[] {
  if (project === SHARED) return allLocales(ws);
  const config = ws.projects[project];
  if (!config) return [];
  return source === ALL_SOURCES ? config.locales : sourceLocales(config, source);
}

export const partOf = (view: Scope): string[] => layersFor(view).map(scopeKey);

/** The glossaries a tab shows, each by its layers: the view's, or one for each language of a view with all of them. */
export function openParts(tab: string, view: Scope, draft: Pick<Workspace, "projects"> | null): string[][] {
  if (tab !== "rules" && tab !== "humans" && tab !== "dnt" && tab !== "terms") return [];
  const locales = tab === "terms" && view.locale === ALL_LOCALES && draft ? localesIn(draft, view) : [];
  // A project can be left without languages. Its own layer still has what "What wins" counts.
  return locales.length > 0 ? locales.map((locale) => partOf({ ...view, locale })) : [partOf(view)];
}

/** How many pending changes sit in one source's layers. */
export const draftsIn = (layers: Marks["layers"], project: string, source: string): number =>
  Object.entries(layers).reduce((sum, [key, layer]) => (key.startsWith(`${project}:${source}:`) ? sum + layer.drafts : sum), 0);

/**
 * Whether to offer the Source picker: with several sources, while a lone source's own layers still hold entries, or when it's
 * written in another language, since only its own layers can turn an inherited preferred translation back on.
 */
export const showsSources = (sourcesWithEntries: string[], project: Project): boolean =>
  project.sources.length > 1 ||
  project.sources.some((s) => sourcesWithEntries.includes(`${project.id}:${s.id}`) || hasOtherLanguage(project, s.id));

/** Sources a grant can name: only a specific project's, because all-project and shared grants take source "*". */
export const grantSources = (projects: Record<string, Project>, project: string): ContentSource[] =>
  project === "*" || project === SHARED ? [] : (projects[project]?.sources ?? []);

/** Enabled accounts that can download one source's bundle. */
export const bundleReaders = (accounts: ServiceAccount[], project: string, source: string, retired: RetiredSource[]): ServiceAccount[] =>
  accounts.filter((a) => accountCan(a, "glossary:read", { project, source, locale: ALL_LOCALES }, retired));

/** What "Create read token" makes for one source: an account that can only download that source's bundle. */
export function readTokenAccount(project: Project, source: string): { name: string; grants: AccountGrant[] } {
  // Account names stop at 200 characters, which a project or source name alone can reach.
  return {
    name: `${sourceLabel(project, source).slice(0, 200 - " read token".length)} read token`,
    grants: [{ project: project.id, source, locale: "*", permissions: ["glossary:read"] }],
  };
}

/** Whether a key or linked identity still lets its account in at `at`, or why not. */
export const credentialStatus = (c: Credential, at: string): "active" | "expired" | "revoked" =>
  c.revokedAt !== null ? "revoked" : credentialActive(c, at) ? "active" : "expired";

/** Which of a service account's keys or identities an activity event came through, or null for people. */
export function credentialNote(credentials: Credential[], id: string | null): string | null {
  const c = credentials.find((x) => x.id === id);
  if (!c) return null;
  return c.kind === "key" ? `With the key “${c.name}”` : `As the linked identity “${c.name}”`;
}

/** The end of a picked day (YYYY-MM-DD) in local time, as the ISO expiry the server takes; undefined for none. */
export const expiryOf = (day: string): string | undefined => (day === "" ? undefined : new Date(`${day}T23:59:59.999`).toISOString());

/** Why a stored grant covers nothing: it names a deleted project or source, or has no valid source. */
export function deadGrant(g: PublishGrant, retired: RetiredSource[]): string | null {
  if (typeof g.source !== "string" || g.source === ALL_SOURCES) return "No valid source: covers nothing";
  if (isDeletedProject(g.project, retired)) return "Deleted project: covers nothing";
  return g.source !== "*" && retired.some((r) => r.project === g.project && r.source === g.source)
    ? "Deleted source: covers nothing"
    : null;
}

/** Whether "Keep mine" can clear a flag: it needs a grant on the flagged entry's published layer, like the server. */
export function canKeep(published: Workspace, ref: string, grants: PublishGrant[], retired: RetiredSource[]): boolean {
  const entity = currentEntity(published, ref);
  return entity !== null && canPublish(grants, entityScope(entity), retired);
}
