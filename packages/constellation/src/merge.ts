import {
  ALL_LOCALES,
  type DntEntry,
  type ListKind,
  type Rule,
  SHARED,
  type Scope,
  type Site,
  type Term,
  layersFor,
  scopeKey,
} from "./model.js";

type Sites = Record<string, Site>;

/** Layers for a view, dropping shared layers when the site switched that list off. */
export function activeLayers(view: Scope, sites: Sites, list: ListKind): Scope[] {
  const layers = layersFor(view);
  if (view.site === SHARED || (sites[view.site]?.useShared[list] ?? true)) return layers;
  return layers.filter((l) => l.site !== SHARED);
}

export interface EffectiveRule {
  rule: Rule;
  /** Lower-layer versions this rule replaces, highest first. */
  replaces: Rule[];
}

const groupBy = <T>(items: Iterable<T>, key: (item: T) => string): Map<string, T[]> => {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
};

const lower = (s: string): string => s.toLowerCase();

/** One rule per ruleId, from the highest layer that has it, in the order rules were first defined. */
export function effectiveRules(rules: Rule[], view: Scope, sites: Sites): EffectiveRule[] {
  const byLayer = groupBy(rules, (r) => scopeKey(r.scope));
  const inPriority = activeLayers(view, sites, "rules").flatMap((l) => byLayer.get(scopeKey(l)) ?? []);
  const byRuleId = groupBy(inPriority, (r) => r.ruleId);
  const result: EffectiveRule[] = [];
  for (const ruleId of new Set(rules.map((r) => r.ruleId))) {
    const [rule, ...replaces] = byRuleId.get(ruleId) ?? [];
    if (rule) result.push({ rule, replaces });
  }
  return result;
}

/** Two entries can match the same text unless both match case and differ. */
// shortcut: plural forms ("Worker" vs "workers") don't count as overlap; compare core's plural forms if conflicts show up.
export const termsOverlap = (a: string, aCase: boolean, b: string, bCase: boolean): boolean =>
  aCase && bCase ? a === b : lower(a) === lower(b);

export interface EffectiveTerm {
  term: Term;
  replaces: Term[];
}

export function effectiveTerms(terms: Term[], view: Scope, sites: Sites): EffectiveTerm[] {
  if (view.locale === ALL_LOCALES) return [];
  const byLayer = groupBy(terms, (t) => scopeKey(t.scope));
  const layers = activeLayers(view, sites, "terms").filter((l) => l.locale === view.locale);
  const result = new Map<string, EffectiveTerm[]>();
  for (const t of layers.flatMap((l) => byLayer.get(scopeKey(l)) ?? [])) {
    const sameKey = result.get(lower(t.source)) ?? [];
    const existing = sameKey.find((e) => termsOverlap(e.term.source, e.term.matchCase, t.source, t.matchCase));
    if (existing) existing.replaces.push(t);
    else result.set(lower(t.source), [...sameKey, { term: t, replaces: [] }]);
  }
  return [...result.values()].flat().sort((a, b) => a.term.source.localeCompare(b.term.source));
}

export interface EffectiveDnt {
  entry: DntEntry;
  /** Set when a preferred translation for this locale wins over the entry. */
  beatenBy?: Term | undefined;
  /** Set when a site or locale layer removed the entry. */
  removedBy?: DntEntry | undefined;
  duplicateOf?: string | undefined;
}

/** Lists add up from Global upwards; "remove" entries drop inherited ones; terminology beats them. */
export function effectiveDnt(dnt: DntEntry[], terms: Term[], view: Scope, sites: Sites): EffectiveDnt[] {
  const byLayer = groupBy(dnt, (d) => scopeKey(d.scope));
  const result: EffectiveDnt[] = [];
  const byTerm = new Map<string, EffectiveDnt[]>();
  for (const layer of activeLayers(view, sites, "dnt").reverse()) {
    for (const entry of byLayer.get(scopeKey(layer)) ?? []) {
      const sameKey = byTerm.get(lower(entry.term)) ?? [];
      if (entry.action === "add") {
        const added = { entry };
        result.push(added);
        byTerm.set(lower(entry.term), [...sameKey, added]);
      } else {
        for (const r of sameKey) if (termsOverlap(r.entry.term, r.entry.matchCase, entry.term, entry.matchCase)) r.removedBy = entry;
      }
    }
  }
  const localTerms = groupBy(
    effectiveTerms(terms, view, sites).map((e) => e.term),
    (t) => lower(t.source),
  );
  for (const r of result) {
    const key = lower(r.entry.term);
    const beatenBy = localTerms.get(key)?.find((t) => termsOverlap(r.entry.term, r.entry.matchCase, t.source, t.matchCase));
    if (beatenBy) r.beatenBy = beatenBy;
    const duplicate = byTerm.get(key)?.find((o) => o !== r && o.entry.term !== r.entry.term && !(o.entry.matchCase && r.entry.matchCase));
    if (duplicate) r.duplicateOf = duplicate.entry.term;
  }
  return result;
}
