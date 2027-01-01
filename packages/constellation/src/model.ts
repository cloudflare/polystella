import type { GlossaryEntryFlags, GlossaryInflectionRules } from "@cloudflare/polystella-core";
import type { CatalogTranslationOptions } from "@cloudflare/polystella-core/catalog/translate";

/** The pseudo-project holding layers that every project can inherit. */
export const SHARED = "shared";
/** The pseudo-locale for layers that apply to every locale. */
export const ALL_LOCALES = "global";
/** The pseudo-source for project and shared layers, which apply to every content source. Never a source id. */
export const ALL_SOURCES = "all";
/** The content source every project has and can't delete. */
export const DEFAULT_SOURCE = "default";

/** One layer: a project id (or SHARED), a content source (or ALL_SOURCES) and a locale (or ALL_LOCALES). */
export interface Scope {
  project: string;
  source: string;
  locale: string;
}

export const scopeKey = (s: Scope): string => `${s.project}:${s.source}:${s.locale}`;

/** The layer a `scopeKey` names. */
export function scopeOfKey(key: string): Scope {
  const [project = "", source = "", locale = ""] = key.split(":");
  return { project, source, locale };
}
export const sameScope = (a: Scope, b: Scope): boolean => a.project === b.project && a.source === b.source && a.locale === b.locale;

/** Layers that feed a view, highest priority first: source beats project beats shared, then locale beats all locales within each. */
export function layersFor(view: Scope): Scope[] {
  const { project, source, locale } = view;
  const candidates: Scope[] = [
    view,
    { project, source, locale: ALL_LOCALES },
    { project, source: ALL_SOURCES, locale },
    { project, source: ALL_SOURCES, locale: ALL_LOCALES },
    { project: SHARED, source: ALL_SOURCES, locale },
    { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES },
  ];
  return candidates.filter((c, i) => candidates.findIndex((o) => sameScope(o, c)) === i);
}

export type ListKind = "rules" | "dnt" | "terms";
export type SendMode = "always" | "contains" | "matches";

export interface Rule {
  id: string;
  /** Stable across renames and shared by every override of the same rule. */
  ruleId: string;
  scope: Scope;
  category: string;
  instruction: string;
  send: SendMode;
  terms: string[];
  pattern: string;
}

/** Compiles a rule pattern exactly as PolyStella runs `when.pattern`: no flags, so case-sensitive. */
export function rulePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

/** Matching flags are PolyStella's own, with its defaults: a flag left unset is off, except `warnOnly`, which follows `inflections`. */
export interface DntEntry extends GlossaryEntryFlags {
  id: string;
  scope: Scope;
  term: string;
}

export interface Term extends GlossaryEntryFlags {
  id: string;
  /** Always a real locale, never ALL_LOCALES. */
  scope: Scope;
  source: string;
  /** The first approved translation. */
  translation: string;
  /** More equally approved translations. */
  otherTranslations?: string[] | undefined;
  warning?: string | undefined;
}

/** Every approved translation of a term, first one first, without repeats. */
export const translationsOf = (t: Pick<Term, "translation" | "otherTranslations">): [string, ...string[]] => [
  t.translation,
  ...new Set((t.otherTranslations ?? []).filter((other) => other !== t.translation)),
];

/**
 * Turns inherited entries off or back on in one layer. Never a copy: an on marker follows the nearest
 * real version below it, so edits there keep flowing.
 */
export interface Marker {
  id: string;
  scope: Scope;
  list: ListKind;
  /** The ruleId, or the source text of a preferred translation or Do not translate term. */
  key: string;
  /** Preferred translations and Do not translate only: links to entries the way their Ignore capitalisation does. Unset links by exact capitalisation. */
  ignoreCase?: boolean | undefined;
  state: "on" | "off";
}

/** The language part of a locale, as PolyStella picks inflection rules: "pt" for pt-BR. "" for a missing or malformed tag. */
export function languageOf(locale: string | undefined): string {
  if (locale === undefined) return "";
  try {
    return new Intl.Locale(locale).language;
  } catch {
    return "";
  }
}

/** Inflection rules always live in this layer: they describe a language, not a project's choices. */
export const INFLECTION_SCOPE: Scope = { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES };

/** One language's inflection rules, in PolyStella's shape. A list left unset keeps PolyStella's built-in one; a set list replaces it. */
export interface InflectionRules {
  /** A language code, never a locale: "pt" rules apply to pt-BR and pt-PT alike. */
  language: string;
  /** Always INFLECTION_SCOPE. */
  scope: Scope;
  /** Suffix rules: `[ending, replacement]` pairs. */
  suffixes?: [string, string][] | undefined;
  /** Whole-word rules: groups of forms of one word. */
  words?: string[][] | undefined;
}

/** Every language's rules in the shape PolyStella's matcher takes. */
export const glossaryInflectionRules = (rules: InflectionRules[]): GlossaryInflectionRules =>
  Object.fromEntries(
    rules.map((r) => [r.language, { ...(r.suffixes ? { suffixes: r.suffixes } : {}), ...(r.words ? { words: r.words } : {}) }]),
  );

/** Notes for people. Never sent to the model. */
export interface Readme {
  scope: Scope;
  body: string;
}

/** What a content source's content can be. */
export const CONTENT_FORMATS = ["text", "catalog", "json", "yaml", "toml", "markdown", "mdx"] as const;
export type ContentFormat = (typeof CONTENT_FORMATS)[number];

/** The formats a source can choose fields for. */
export const FIELD_FORMATS: readonly ContentFormat[] = ["json", "yaml", "toml", "markdown", "mdx"];

/** Each field walks the whole content, so many of them would make a small request slow. */
export const MAX_FIELDS = 50;

/** True when a format's fields are front matter, of which PolyStella translates only top-level strings and lists of strings. */
export const hasFrontMatter = (format: ContentFormat | undefined): boolean => format === "markdown" || format === "mdx";

/** How a catalog's messages write placeholders, as PolyStella names it. */
export type MessageSyntax = NonNullable<CatalogTranslationOptions["messageSyntax"]>;
export const MESSAGE_SYNTAXES = ["polystella", "icu"] as const satisfies readonly MessageSyntax[];

/** A named collection of a project's content, with its own layers on top of the project's. */
export interface ContentSource {
  /** Permanent, because bundle URLs name it; a deleted source's id is never used again in its project. */
  id: string;
  name: string;
  /** A subset of the project's locales. Unset uses all of them, including ones added later. */
  locales?: string[] | undefined;
  /** The locale this source's content is written in. Unset uses the project's; read it with `sourceLocaleOf`. */
  sourceLocale?: string | undefined;
  // The settings below are defaults for translation requests: they never reach a bundle, so changing one makes no release.
  format?: ContentFormat | undefined;
  /** PolyStella key paths to translate, such as `products.*.name`; one top-level key each in front matter. At most MAX_FIELDS, and only with a format in FIELD_FORMATS. */
  fields?: string[] | undefined;
  /** Only with the `catalog` format. */
  messageSyntax?: MessageSyntax | undefined;
}

/** A project's content settings. They change through releases, like rules do. */
export interface Project {
  id: string;
  name: string;
  /** Every locale the project's sources may use. */
  locales: string[];
  /** The locale the project's content is written in; picks the source language's inflection rules. Required when saving, but older projects lack it. */
  sourceLocale?: string | undefined;
  /** Off turns every shared entry of that list off for the project; an on marker in its layers brings one back. */
  useShared: Record<ListKind, boolean>;
  /** Always includes DEFAULT_SOURCE. Each source publishes its own bundle. */
  sources: ContentSource[];
}

/** The locales a source uses; none for a source the project doesn't have. */
export function sourceLocales(project: Project, source: string): string[] {
  const found = project.sources.find((s) => s.id === source);
  return found ? (found.locales ?? project.locales) : [];
}

/**
 * The locale a source's content is written in: its own, else its project's, which is also the answer for ALL_SOURCES.
 * Not `sourceLocales()`, which lists the locales a content source is translated into.
 */
export const sourceLocaleOf = (project: Project, source: string): string | undefined =>
  project.sources.find((s) => s.id === source)?.sourceLocale ?? project.sourceLocale;

/** Every locale a request can translate a source into: the ones it uses, and those its project and the source itself are written in. */
export const requestLocales = (project: Project, source: string): string[] => [
  ...new Set(
    [...sourceLocales(project, source), project.sourceLocale, sourceLocaleOf(project, source)].filter((locale) => locale !== undefined),
  ),
];

/** Whether a source is written in another language than its project, so preferred translations from below it don't fit its text. */
export function hasOtherLanguage(project: Project, source: string): boolean {
  const own = languageOf(sourceLocaleOf(project, source));
  const inherited = languageOf(project.sourceLocale);
  return own !== "" && inherited !== "" && own !== inherited;
}

/** Everything that goes into bundles and READMEs: the published state, or a draft view of it. */
export interface Workspace {
  projects: Record<string, Project>;
  rules: Rule[];
  dnt: DntEntry[];
  terms: Term[];
  readmes: Readme[];
  markers: Marker[];
  inflections: InflectionRules[];
}

/** Every locale some project uses: the locales that get shared layers. */
export const allLocales = (ws: Pick<Workspace, "projects">): string[] =>
  [...new Set(Object.values(ws.projects).flatMap((s) => s.locales))].sort();

/** How one content source's bundle is fetched. Changes apply right away, without a release. */
export interface SourceDelivery {
  project: string;
  source: string;
  /** The release `{project}/{source}.json` serves; null serves the latest. */
  pin: number | null;
  fetchedAt: string | null;
  fetchedRelease: number | null;
}

/** A deleted content source. Its id stays taken in its project, because bundle URLs may have named it. */
export interface RetiredSource {
  project: string;
  source: string;
}

/**
 * "*" matches any project, source or locale. Source "*" is the only one that covers ALL_SOURCES layers,
 * so a source grant never reaches its project's or the shared layers. A specific source needs a specific project.
 */
export interface PublishGrant {
  project: string;
  source: string;
  locale: string;
}

export interface Person {
  /** Identifies the person everywhere, e.g. in Change.by. */
  email: string;
  name: string;
  /** Layers this person can publish directly; everywhere else they request approval. */
  grants: PublishGrant[];
}

/** A grant naming a source covers only that source's own layers, and nothing once the source is deleted. */
const coversSource = (g: PublishGrant, scope: Scope, retired: RetiredSource[]): boolean =>
  g.source === "*" ||
  (scope.source !== ALL_SOURCES &&
    g.source === scope.source &&
    !retired.some((r) => r.project === scope.project && r.source === scope.source));

/** Whether `project` was deleted: every project keeps its default source, so only deleting the project retires it. */
export const isDeletedProject = (project: string, retired: RetiredSource[]): boolean =>
  retired.some((r) => r.project === project && r.source === DEFAULT_SOURCE);

/**
 * Whether a grant covers `scope`. `retired` are the deleted sources: grants naming one of them, or a deleted
 * project, stay stored but cover nothing.
 */
export const canPublish = (grants: PublishGrant[], scope: Scope, retired: RetiredSource[]): boolean =>
  grants.some(
    (g) =>
      (g.project === "*" || (g.project === scope.project && !isDeletedProject(g.project, retired))) &&
      coversSource(g, scope, retired) &&
      (g.locale === "*" || g.locale === scope.locale),
  );

/** What a service account may do. `translate` never implies `glossary:read`; publishing and approving stay with people. */
export const PERMISSIONS = ["translate", "glossary:read", "glossary:draft", "usage:read"] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** For background jobs of other callers. No grant can hold them yet, because no route checks them: then they join `PERMISSIONS`. */
export type JobPermission = "jobs:read" | "jobs:manage";

/** A service account grant: the people scope, each part allowing "*", and what the account may do there. */
export interface AccountGrant extends PublishGrant {
  permissions: Permission[];
}

/** A named machine caller, independent of projects. Disabled, never deleted, so its history keeps its name. */
export interface ServiceAccount {
  /** Permanent; `serviceAccountRef` names the account wherever a person's email would be. */
  id: string;
  name: string;
  grants: AccountGrant[];
  disabled: boolean;
}

/** Never an email, which always holds "@", so a service account can't pass for a person or the reverse. */
export const SERVICE_ACCOUNT_PREFIX = "service-account:";
export const serviceAccountRef = (id: string): string => `${SERVICE_ACCOUNT_PREFIX}${id}`;
/** How activity names a service account, so nobody mistakes it for a person. */
export const serviceAccountLabel = (account: { name: string }): string => `${account.name} (service account)`;

/** Why a grant can't hold its permissions, or null. A bundle and a usage report hold every locale. */
export const accountGrantProblem = (g: AccountGrant): string | null =>
  g.locale !== "*" && g.permissions.some((p) => p === "glossary:read" || p === "usage:read")
    ? 'glossary:read and usage:read need locale "*", because a bundle and a usage report hold every locale'
    : null;

/** Whether an enabled account may do `permission` in `scope`, counting only the grants that list it. */
export const accountCan = (
  account: ServiceAccount,
  permission: Permission | JobPermission,
  scope: Scope,
  retired: RetiredSource[],
): boolean =>
  !account.disabled &&
  canPublish(
    account.grants.filter((g) => g.permissions.some((p) => p === permission)),
    scope,
    retired,
  );

/** Whether an enabled account's grants listing `permission` reach a source in any locale. */
const reachesSource = (
  account: ServiceAccount,
  permission: Permission,
  project: string,
  source: string,
  retired: RetiredSource[],
): boolean =>
  !account.disabled &&
  account.grants.some(
    (g) =>
      g.permissions.includes(permission) &&
      (g.project === "*" || g.project === project) &&
      coversSource(g, { project, source, locale: ALL_LOCALES }, retired),
  );

/**
 * The one project and source a service account's request means, or null: the named project, else its only project with
 * `permission`; then the named source, else its only eligible source, else its eligible `default`. Never a fallback for a
 * name, and null alike for missing and not allowed, so callers can't probe for names. Only names count, never content.
 */
export function resolveSource(
  account: ServiceAccount,
  permission: Permission,
  named: { project?: string | undefined; source?: string | undefined },
  workspace: Pick<Workspace, "projects">,
  retired: RetiredSource[],
): { project: string; source: string } | null {
  const eligible = (p: Project): string[] => p.sources.map((s) => s.id).filter((s) => reachesSource(account, permission, p.id, s, retired));
  const projects = Object.values(workspace.projects).filter((p) => eligible(p).length > 0);
  const project =
    named.project === undefined ? (projects.length === 1 ? projects[0] : undefined) : projects.find((p) => p.id === named.project);
  if (!project) return null;
  const sources = eligible(project);
  const source =
    named.source !== undefined
      ? sources.find((s) => s === named.source)
      : sources.length === 1
        ? sources[0]
        : sources.find((s) => s === DEFAULT_SOURCE);
  return source === undefined ? null : { project: project.id, source };
}

/** A service account's API key or linked machine identity. `id` is safe to show and record; a key's secret is shown once and never stored. */
export interface Credential {
  id: string;
  account: string;
  kind: "key" | "identity";
  name: string;
  /** The verified machine id an identity links, such as an Access service token's Client ID; null for keys. */
  subject: string | null;
  createdAt: string;
  createdBy: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
}

/** Whether a credential still lets its account in at `at`, an ISO time. */
export const credentialActive = (c: Pick<Credential, "expiresAt" | "revokedAt">, at: string): boolean =>
  c.revokedAt === null && (c.expiresAt === null || c.expiresAt > at);

/**
 * Whether a grant covers a source's pin. A pin is not a locale layer, so only a grant for every locale counts, not one
 * for the All-locales layer.
 */
export const canDeliver = (grants: PublishGrant[], project: string, source: string, retired: RetiredSource[]): boolean =>
  canPublish(
    grants.filter((g) => g.locale === "*"),
    { project, source, locale: ALL_LOCALES },
    retired,
  );

export type ActivityType = "publish" | "request" | "delivery" | "people" | "models";

export interface ActivityEvent {
  id: string;
  at: string;
  /** A person's email, or `serviceAccountRef(id)`. */
  by: string;
  type: ActivityType;
  title: string;
  detail: string;
  /** Links the event to a request, whose current status the feed shows. */
  requestId: string | null;
  /** The `Credential` a service account acted with, so keys stay apart across rotation; null for people. */
  credential: string | null;
}
