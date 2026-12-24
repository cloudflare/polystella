import {
  doNotTranslateTerm,
  selectGlossaryForText,
  type DoNotTranslateEntry,
  type Glossary,
  type GlossaryMatchOptions,
  type PreferredTranslation,
  type StyleRule,
} from "./glossary.js";
import { canonicalTermEntry, entryFlags } from "./glossary-schema.js";
import type { Segment } from "./segment.js";

// The root entrypoint exports only `selectApplicableGlossary` and `ApplicableGlossary`; the rest is internal.

/**
 * The glossary guidance one message or group uses, from `selectApplicableGlossary`. It holds no version, so a new
 * glossary release that leaves these entries alone gives the same value.
 */
export interface ApplicableGlossary {
  /** Do-not-translate entries the unit uses, in canonical form, sorted by term. */
  doNotTranslate: DoNotTranslateEntry[];
  /** Preferred translations the unit uses, in canonical form, sorted by source term. */
  preferredTranslations: Record<string, PreferredTranslation>;
  /** Style rules without `when`, and those whose `when` the unit meets, in glossary order. */
  styleRules: StyleRule[];
  notes: string;
}

export type ApplicableGlossaryOptions = GlossaryMatchOptions & {
  /** Text the model reads beside the unit, such as a page's title; terms in it apply too. Segment hints never count. */
  documentContext?: string | undefined;
};

/**
 * The applicable glossary for one message or group (`unit`, its segments): the entries whose term appears in a
 * segment's source text or in the document context, the style rules whose `when` one of those texts meets, every
 * style rule without `when`, and the notes. A segment's `context` hint never counts. It depends only on those texts and the entries that match them, never on the order of
 * `unit`, other messages or unrelated entries.
 */
export function selectApplicableGlossary(
  glossary: Glossary,
  unit: readonly Pick<Segment, "text">[],
  options: ApplicableGlossaryOptions = {},
): ApplicableGlossary {
  const { documentContext, ...match } = options;
  return applicableTo(glossary, unit, match, documentSelection(glossary, documentContext, match));
}

/** What the document context uses, the same for every unit of a call. */
function documentSelection(glossary: Glossary, documentContext: string | undefined, match: GlossaryMatchOptions): Glossary[] {
  return documentContext === undefined || documentContext.trim() === ""
    ? []
    : [selectGlossaryForText(glossary, documentContext, match).glossary];
}

function applicableTo(
  glossary: Glossary,
  unit: readonly Pick<Segment, "text">[],
  match: GlossaryMatchOptions,
  fromDocument: readonly Glossary[],
): ApplicableGlossary {
  // Each text on its own, so a term can't match across the join between two segments.
  const selections = [...unit.map(({ text }) => selectGlossaryForText(glossary, text, match).glossary), ...fromDocument];
  const used = <T>(pick: (selection: Glossary) => readonly T[]): Set<T> => new Set(selections.flatMap(pick));
  const doNotTranslate = used((selection) => selection.doNotTranslate);
  const preferred = used((selection) => Object.keys(selection.preferredTranslations));
  const rules = used((selection) => selection.styleRules);
  return {
    doNotTranslate: glossary.doNotTranslate
      .filter((entry) => doNotTranslate.has(entry))
      .map((entry) => canonicalTermEntry("term", doNotTranslateTerm(entry), entryFlags(entry)))
      // One term can be listed twice with different flags; the canonical JSON breaks that tie.
      .sort((a, b) => compare(doNotTranslateTerm(a), doNotTranslateTerm(b)) || compare(JSON.stringify(a), JSON.stringify(b))),
    preferredTranslations: Object.fromEntries(
      Object.entries(glossary.preferredTranslations)
        .filter(([source]) => preferred.has(source))
        .sort(([a], [b]) => compare(a, b))
        .map(([source, target]) => [
          source,
          canonicalTermEntry("translation", typeof target === "string" ? target : target.translation, entryFlags(target)),
        ]),
    ),
    styleRules: glossary.styleRules.filter((rule) => rule.when === undefined || rules.has(rule)),
    notes: glossary.notes,
  };
}

/** Each segment id → the applicable glossary of the message or group it belongs to, chosen once for the whole unit. */
export function applicableBySegment(
  glossary: Glossary,
  units: readonly (readonly Segment[])[],
  options: ApplicableGlossaryOptions,
): Map<string, ApplicableGlossary> {
  const { documentContext, ...match } = options;
  // A term found in a unit is also found in every unit's text joined, so one pass narrows what each unit is searched for.
  const joined = selectGlossaryForText(glossary, [...units.flat().map(({ text }) => text), documentContext ?? ""].join("\n"), match);
  // A pattern can anchor to one segment's start or end, so it is tested on each unit whatever the joined text gave.
  const candidates: Glossary = {
    ...joined.glossary,
    styleRules: glossary.styleRules.filter(
      (rule) => rule.when === undefined || "pattern" in rule.when || joined.glossary.styleRules.includes(rule),
    ),
  };
  const fromDocument = documentSelection(candidates, documentContext, match);
  const bySegment = new Map<string, ApplicableGlossary>();
  for (const unit of units) {
    const applicable = applicableTo(candidates, unit, match, fromDocument);
    for (const { id } of unit) bySegment.set(id, applicable);
  }
  return bySegment;
}

/** One request's glossary: each entry its segments use, with the ids it applies to, or none when it applies to all of them. */
export interface RequestGlossary {
  doNotTranslate: Array<{ entry: DoNotTranslateEntry; only: string[] }>;
  preferredTranslations: Array<{ source: string; target: PreferredTranslation; only: string[] }>;
  styleRules: Array<{ rule: StyleRule; only: string[] }>;
  notes: string;
}

/**
 * Merges the applicable glossaries of `segments` in `glossary`'s order. Without `applicable`, every entry of `glossary`
 * applies to every segment, as `buildPrompt` has always sent it.
 */
export function requestGlossary(
  glossary: Glossary,
  segments: readonly Segment[],
  applicable?: ReadonlyMap<string, ApplicableGlossary>,
): RequestGlossary {
  if (applicable === undefined) {
    return {
      doNotTranslate: glossary.doNotTranslate.map((entry) => ({ entry, only: [] })),
      preferredTranslations: Object.entries(glossary.preferredTranslations).map(([source, target]) => ({ source, target, only: [] })),
      styleRules: glossary.styleRules.map((rule) => ({ rule, only: [] })),
      notes: glossary.notes,
    };
  }
  // Which segments use each entry, by its canonical form, source term or rule.
  const doNotTranslateUsers = new Map<string, string[]>();
  const preferredUsers = new Map<string, string[]>();
  const ruleUsers = new Map<StyleRule, string[]>();
  const addUser = <K>(users: Map<K, string[]>, key: K, id: string): void => {
    const ids = users.get(key);
    if (ids === undefined) users.set(key, [id]);
    else if (ids.at(-1) !== id) ids.push(id);
  };
  for (const { id } of segments) {
    const unit = applicable.get(id);
    if (unit === undefined) continue;
    for (const entry of unit.doNotTranslate) addUser(doNotTranslateUsers, JSON.stringify(entry), id);
    for (const source of Object.keys(unit.preferredTranslations)) addUser(preferredUsers, source, id);
    for (const rule of unit.styleRules) addUser(ruleUsers, rule, id);
  }
  // An entry every segment uses needs no list of ids.
  const scoped = (ids: string[] | undefined): string[] | undefined => (ids?.length === segments.length ? [] : ids);
  const result: RequestGlossary = { doNotTranslate: [], preferredTranslations: [], styleRules: [], notes: glossary.notes };
  for (const entry of glossary.doNotTranslate) {
    const only = scoped(doNotTranslateUsers.get(JSON.stringify(canonicalTermEntry("term", doNotTranslateTerm(entry), entryFlags(entry)))));
    if (only !== undefined) result.doNotTranslate.push({ entry, only });
  }
  for (const [source, target] of Object.entries(glossary.preferredTranslations)) {
    const only = scoped(preferredUsers.get(source));
    if (only !== undefined) result.preferredTranslations.push({ source, target, only });
  }
  for (const rule of glossary.styleRules) {
    const only = scoped(ruleUsers.get(rule));
    if (only !== undefined) result.styleRules.push({ rule, only });
  }
  return result;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
