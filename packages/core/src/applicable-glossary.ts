import {
  doNotTranslateTerm,
  EMPTY_GLOSSARY,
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
  // Each text on its own, so a term can't match across the join between two segments.
  const selections = unit.map(({ text }) => selectGlossaryForText(glossary, text, match).glossary);
  return mergeSelections(glossary, [...selections, selectForDocument(glossary, documentContext, match)]);
}

/** What the document context uses, the same for every unit of a call. */
function selectForDocument(glossary: Glossary, documentContext: string | undefined, match: GlossaryMatchOptions): Glossary {
  return documentContext === undefined || documentContext.trim() === ""
    ? EMPTY_GLOSSARY
    : selectGlossaryForText(glossary, documentContext, match).glossary;
}

/** Every entry of `glossary` that one of `selections` holds, in canonical form and order. */
function mergeSelections(glossary: Glossary, selections: readonly Glossary[]): ApplicableGlossary {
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
  const fromDocument = selectForDocument(candidates, documentContext, match);
  const shared = mergeSelections(candidates, [fromDocument]);
  // Units are searched only for what isn't in `shared`, which every unit that adds nothing gets.
  const rest: Glossary = {
    ...EMPTY_GLOSSARY,
    doNotTranslate: without(candidates.doNotTranslate, fromDocument.doNotTranslate),
    preferredTranslations: Object.fromEntries(
      Object.entries(candidates.preferredTranslations).filter(([source]) => !Object.hasOwn(fromDocument.preferredTranslations, source)),
    ),
    styleRules: without(candidates.styleRules, shared.styleRules),
  };
  const bySegment = new Map<string, ApplicableGlossary>();
  for (const unit of units) {
    const added = unit.map(({ text }) => selectGlossaryForText(rest, text, match).glossary).filter(hasEntries);
    const applicable = added.length === 0 ? shared : mergeSelections(candidates, [fromDocument, ...added]);
    for (const { id } of unit) bySegment.set(id, applicable);
  }
  return bySegment;
}

function without<T>(items: readonly T[], excluded: readonly T[]): T[] {
  const skip = new Set(excluded);
  return items.filter((item) => !skip.has(item));
}

const hasEntries = ({ doNotTranslate, preferredTranslations, styleRules }: Glossary): boolean =>
  doNotTranslate.length > 0 || styleRules.length > 0 || Object.keys(preferredTranslations).length > 0;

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
  // Many segments can share one selection, so entries are read once per selection. Each segment keeps its place, because
  // an entry lists its ids in segment order.
  const segmentsOf = new Map<ApplicableGlossary, Array<{ id: string; place: number }>>();
  for (const [place, { id }] of segments.entries()) {
    const unit = applicable.get(id);
    if (unit === undefined) continue;
    const members = segmentsOf.get(unit);
    if (members === undefined) segmentsOf.set(unit, [{ id, place }]);
    else members.push({ id, place });
  }
  // Which selections use each entry, by its canonical form, source term or rule.
  const doNotTranslateUsers = new Map<string, ApplicableGlossary[]>();
  const preferredUsers = new Map<string, ApplicableGlossary[]>();
  const ruleUsers = new Map<StyleRule, ApplicableGlossary[]>();
  const addUser = <K>(users: Map<K, ApplicableGlossary[]>, key: K, unit: ApplicableGlossary): void => {
    const units = users.get(key);
    if (units === undefined) users.set(key, [unit]);
    else if (units.at(-1) !== unit) units.push(unit);
  };
  for (const unit of segmentsOf.keys()) {
    for (const entry of unit.doNotTranslate) addUser(doNotTranslateUsers, JSON.stringify(entry), unit);
    for (const source of Object.keys(unit.preferredTranslations)) addUser(preferredUsers, source, unit);
    for (const rule of unit.styleRules) addUser(ruleUsers, rule, unit);
  }
  // An entry every segment uses needs no list of ids.
  const scoped = (units: ApplicableGlossary[] | undefined): string[] | undefined => {
    const members = units?.flatMap((unit) => segmentsOf.get(unit) ?? []);
    if (members?.length === segments.length) return [];
    return members?.sort((a, b) => a.place - b.place).map(({ id }) => id);
  };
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
