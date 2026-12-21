import {
  ALL_LOCALES,
  ALL_SOURCES,
  DEFAULT_SOURCE,
  type DntEntry,
  type Rule,
  SHARED,
  type Scope,
  type Project,
  type Term,
  type Workspace,
} from "../src/index.js";

export const GLOBAL: Scope = { project: SHARED, source: ALL_SOURCES, locale: ALL_LOCALES };
export const SHARED_DE: Scope = { project: SHARED, source: ALL_SOURCES, locale: "de-DE" };
export const BLOG: Scope = { project: "blog", source: ALL_SOURCES, locale: ALL_LOCALES };
export const BLOG_DE: Scope = { project: "blog", source: ALL_SOURCES, locale: "de-DE" };
/** Any other layer, e.g. `at("blog", "de-DE", "mobile")` or `at("shared", "ja-JP")`. */
export const at = (project: string, locale: string, source: string = ALL_SOURCES): Scope => ({ project, source, locale });

export const rule = (id: string, ruleId: string, scope: Scope, instruction: string, extra: Partial<Rule> = {}): Rule => ({
  id,
  ruleId,
  scope,
  category: ruleId,
  instruction,
  send: "always",
  terms: [],
  pattern: "",
  ...extra,
});

export const dnt = (id: string, scope: Scope, term: string, extra: Partial<DntEntry> = {}): DntEntry => ({
  id,
  scope,
  term,
  matchCase: false,
  action: "add",
  ...extra,
});

export const term = (id: string, scope: Scope, source: string, translation: string, extra: Partial<Term> = {}): Term => ({
  id,
  scope,
  source,
  translation,
  matchCase: false,
  ...extra,
});

export const project = (id: string, locales: string[], extra: Partial<Project> = {}): Project => ({
  id,
  name: id,
  locales,
  useShared: { rules: true, dnt: true, terms: true },
  sources: [{ id: DEFAULT_SOURCE, name: "Default" }],
  ...extra,
});

export const workspace = (extra: Partial<Workspace> = {}): Workspace => ({
  projects: { blog: project("blog", ["de-DE", "ja-JP"]), www: project("www", ["de-DE"]) },
  rules: [],
  dnt: [],
  terms: [],
  readmes: [],
  ...extra,
});
