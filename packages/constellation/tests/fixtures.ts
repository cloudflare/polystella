import { ALL_LOCALES, type DntEntry, type Rule, SHARED, type Scope, type Site, type Term, type Workspace } from "../src/index.js";

export const GLOBAL: Scope = { site: SHARED, locale: ALL_LOCALES };
export const SHARED_DE: Scope = { site: SHARED, locale: "de-DE" };
export const BLOG: Scope = { site: "blog", locale: ALL_LOCALES };
export const BLOG_DE: Scope = { site: "blog", locale: "de-DE" };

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

export const site = (id: string, locales: string[], extra: Partial<Site> = {}): Site => ({
  id,
  name: id,
  locales,
  useShared: { rules: true, dnt: true, terms: true },
  ...extra,
});

export const workspace = (extra: Partial<Workspace> = {}): Workspace => ({
  sites: { blog: site("blog", ["de-DE", "ja-JP"]), www: site("www", ["de-DE"]) },
  rules: [],
  dnt: [],
  terms: [],
  readmes: [],
  ...extra,
});
