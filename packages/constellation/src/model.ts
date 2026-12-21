/** The pseudo-project holding layers that every project can inherit. */
export const SHARED = "shared";
/** The pseudo-locale for layers that apply to every locale. */
export const ALL_LOCALES = "global";

/** One layer: a project id (or SHARED) and a locale (or ALL_LOCALES). */
export interface Scope {
  project: string;
  locale: string;
}

export const scopeKey = (s: Scope): string => `${s.project}:${s.locale}`;
export const sameScope = (a: Scope, b: Scope): boolean => a.project === b.project && a.locale === b.locale;

/** Layers that feed a view, highest priority first: project beats shared, then locale beats all locales. */
export function layersFor(view: Scope): Scope[] {
  const candidates: Scope[] = [
    view,
    { project: view.project, locale: ALL_LOCALES },
    { project: SHARED, locale: view.locale },
    { project: SHARED, locale: ALL_LOCALES },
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
  /** Set when the rule this one overrides became a different rule. */
  review?: string | undefined;
}

/** Compiles a rule pattern exactly as PolyStella runs `when.pattern`: no flags, so case-sensitive. */
export function rulePattern(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

export interface DntEntry {
  id: string;
  scope: Scope;
  term: string;
  matchCase: boolean;
  /** Also match plural forms. Unset takes `PLURALS_BY_DEFAULT.dnt`. */
  plurals?: boolean | undefined;
  /** "remove" drops a term inherited from a lower layer. */
  action: "add" | "remove";
}

export interface Term {
  id: string;
  /** Always a real locale, never ALL_LOCALES. */
  scope: Scope;
  source: string;
  translation: string;
  matchCase: boolean;
  /** Also match plural forms. Unset takes `PLURALS_BY_DEFAULT.term`. */
  plurals?: boolean | undefined;
  warning?: string | undefined;
}

/** PolyStella's plural matching when an entry leaves `plurals` unset: on for terminology, off for Do not translate. */
export const PLURALS_BY_DEFAULT = { dnt: false, term: true } as const;

export const pluralsOn = (entry: DntEntry | Term): boolean =>
  entry.plurals ?? ("source" in entry ? PLURALS_BY_DEFAULT.term : PLURALS_BY_DEFAULT.dnt);

/** Notes for people. Never sent to the model. */
export interface Readme {
  scope: Scope;
  body: string;
}

/** A project's content settings. They change through releases, like rules do. */
export interface Project {
  id: string;
  name: string;
  /** Locales the project's bundle carries. */
  locales: string[];
  /** Off means the project starts empty for that list instead of inheriting shared layers. */
  useShared: Record<ListKind, boolean>;
}

/** Everything that goes into bundles and READMEs: the published state, or a draft view of it. */
export interface Workspace {
  projects: Record<string, Project>;
  rules: Rule[];
  dnt: DntEntry[];
  terms: Term[];
  readmes: Readme[];
}

/** Every locale some project uses: the locales that get shared layers. */
export const allLocales = (ws: Workspace): string[] => [...new Set(Object.values(ws.projects).flatMap((s) => s.locales))].sort();

/** How a project fetches its bundle. Changes apply right away, without a release. */
export interface ProjectDelivery {
  project: string;
  /** The release `{project}.json` serves; null serves the latest. */
  pin: number | null;
  hasToken: boolean;
  fetchedAt: string | null;
  fetchedRelease: number | null;
}

/** "*" matches any project or locale. */
export interface PublishGrant {
  project: string;
  locale: string;
}

export interface Person {
  /** Identifies the person everywhere, e.g. in Change.by. */
  email: string;
  name: string;
  /** Layers this person can publish directly; everywhere else they request approval. */
  grants: PublishGrant[];
}

export const canPublish = (grants: PublishGrant[], scope: Scope): boolean =>
  grants.some((g) => (g.project === "*" || g.project === scope.project) && (g.locale === "*" || g.locale === scope.locale));

export type ActivityType = "publish" | "request" | "delivery" | "people";

export interface ActivityEvent {
  id: string;
  at: string;
  by: string;
  type: ActivityType;
  title: string;
  detail: string;
  /** Links the event to a request, whose current status the feed shows. */
  requestId: string | null;
}
