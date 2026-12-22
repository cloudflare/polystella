import {
  ALL_LOCALES,
  ALL_SOURCES,
  type AccountGrant,
  type Change,
  type ContentSource,
  type Credential,
  DEFAULT_SOURCE,
  type Project,
  type PublishGrant,
  type RetiredSource,
  SHARED,
  type ServiceAccount,
  type Workspace,
  accountCan,
  canPublish,
  credentialActive,
  currentEntity,
  entityScope,
  isDeletedProject,
  sourceLocales,
} from "../../src/index.js";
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

/** The locales the project's bundle carries: its default source's. */
export const bundleLocales = (project: Project): string[] => sourceLocales(project, DEFAULT_SOURCE);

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

/** Sources a grant can name: only a specific project's, because all-project and shared grants take source "*". */
export const grantSources = (projects: Record<string, Project>, project: string): ContentSource[] =>
  project === "*" || project === SHARED ? [] : (projects[project]?.sources ?? []);

/** Enabled accounts that can download one source's bundle. */
export const bundleReaders = (accounts: ServiceAccount[], project: string, source: string, retired: RetiredSource[]): ServiceAccount[] =>
  accounts.filter((a) => accountCan(a, "glossary:read", { project, source, locale: ALL_LOCALES }, retired));

/** What "Create read token" makes for one source: an account that can only download that source's bundle. */
export function readTokenAccount(project: Project, source: string): { name: string; grants: AccountGrant[] } {
  const sourceName = source === DEFAULT_SOURCE ? "" : ` · ${project.sources.find((s) => s.id === source)?.name ?? source}`;
  // Account names stop at 200 characters, which a project or source name alone can reach.
  return {
    name: `${`${project.name}${sourceName}`.slice(0, 200 - " read token".length)} read token`,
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
