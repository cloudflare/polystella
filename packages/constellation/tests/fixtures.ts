import { ALL_LOCALES, type DntEntry, type Rule, SHARED, type Scope, type Project, type Term, type Workspace } from "../src/index.js";

export const GLOBAL: Scope = { project: SHARED, locale: ALL_LOCALES };
export const SHARED_DE: Scope = { project: SHARED, locale: "de-DE" };
export const BLOG: Scope = { project: "blog", locale: ALL_LOCALES };
export const BLOG_DE: Scope = { project: "blog", locale: "de-DE" };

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
