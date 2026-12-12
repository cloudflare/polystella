/** Sends a style rule only when the batch text mentions one of `terms`, or `pattern` (a JS regex) matches it. */
export type StyleRuleCondition = { terms: string[] } | { pattern: string };

/** Categorized prose instruction applied throughout a translation. */
export interface StyleRule {
  category: string;
  instruction: string;
  example?: string;
  when?: StyleRuleCondition | undefined;
}

/** Optional switches on a term's object form. Each defaults to false, and an object with none on means the same as the plain string. */
export interface GlossaryEntryFlags {
  /** Match only the exact capitalisation. */
  matchCase?: boolean | undefined;
}

/** Every key of `GlossaryEntryFlags`, for validators and hashing; add new flags here too. */
export const GLOSSARY_ENTRY_FLAGS = ["matchCase"] as const satisfies ReadonlyArray<keyof GlossaryEntryFlags>;

export type DoNotTranslateEntry = string | ({ term: string } & GlossaryEntryFlags);
export type PreferredTranslation = string | ({ translation: string } & GlossaryEntryFlags);

/** Locale-specific terminology and style constraints supplied to the model. */
export interface Glossary {
  version: string;
  doNotTranslate: DoNotTranslateEntry[];
  preferredTranslations: Record<string, PreferredTranslation>;
  styleRules: StyleRule[];
  notes: string;
}

export function doNotTranslateTerm(entry: DoNotTranslateEntry): string {
  return typeof entry === "string" ? entry : entry.term;
}

export function preferredTranslationText(value: PreferredTranslation): string {
  return typeof value === "string" ? value : value.translation;
}

/** Whether a term's flag is on; plain strings have every flag off. */
export function entryFlag(entry: DoNotTranslateEntry | PreferredTranslation, flag: keyof GlossaryEntryFlags): boolean {
  return typeof entry !== "string" && entry[flag] === true;
}

export const EMPTY_GLOSSARY: Glossary = {
  version: "",
  doNotTranslate: [],
  preferredTranslations: {},
  styleRules: [],
  notes: "",
};

export interface GlossaryMatchOptions {
  /** Let any letters follow a term, so `Access` also matches "Accessibility". Default: the term must end at a word boundary. */
  matchInflections?: boolean | undefined;
}

/** What a batch's prompt carried, for debug traces. */
export interface GlossaryStats {
  totalTerms: number;
  sentTerms: number;
  /** Characters of the terms (and their translations) sent. */
  sentCharacters: number;
  totalRules: number;
  sentRules: number;
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

/**
 * Keeps only the `doNotTranslate` terms and `preferredTranslations` whose source term appears in `text`,
 * starting at a word boundary and case-insensitively unless the entry sets `matchCase`. Style rules stay
 * unless their `when` condition misses; notes always stay.
 */
export function selectGlossaryForText(
  glossary: Glossary,
  text: string,
  options: GlossaryMatchOptions = {},
): { glossary: Glossary; stats: GlossaryStats } {
  const spaced = collapseWhitespace(text);
  const lowered = spaced.toLowerCase();
  const matchInflections = options.matchInflections === true;
  const appears = (term: string, matchCase = false): boolean =>
    matchCase
      ? termAppears(spaced, collapseWhitespace(term), matchInflections)
      : termAppears(lowered, collapseWhitespace(term).toLowerCase(), matchInflections);
  const doNotTranslate = glossary.doNotTranslate.filter((entry) => appears(doNotTranslateTerm(entry), entryFlag(entry, "matchCase")));
  const preferred = Object.entries(glossary.preferredTranslations).filter(([source, target]) =>
    appears(source, entryFlag(target, "matchCase")),
  );
  // shortcut: patterns are trusted config and run without a time limit; sandbox them if glossaries ever come from untrusted users.
  const styleRules = glossary.styleRules.filter(
    ({ when }) => when === undefined || ("terms" in when ? when.terms.some((term) => appears(term)) : new RegExp(when.pattern).test(text)),
  );
  const sentCharacters =
    doNotTranslate.reduce((total, entry) => total + doNotTranslateTerm(entry).length, 0) +
    preferred.reduce((total, [source, target]) => total + source.length + preferredTranslationText(target).length, 0);
  return {
    glossary: { ...glossary, doNotTranslate, preferredTranslations: Object.fromEntries(preferred), styleRules },
    stats: {
      totalTerms: glossary.doNotTranslate.length + Object.keys(glossary.preferredTranslations).length,
      sentTerms: doNotTranslate.length + preferred.length,
      sentCharacters,
      totalRules: glossary.styleRules.length,
      sentRules: styleRules.length,
    },
  };
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

// shortcut: CJK and Thai have no spaces, so a term next to another word still counts as bounded only by non-letters; add script-aware boundaries if a non-English source needs them.
function termAppears(haystack: string, term: string, matchInflections: boolean): boolean {
  if (term.trim().length === 0) return false;
  // A term edge that isn't a letter or digit, like ".NET" or "C++", is its own boundary.
  const checkStart = WORD_CHARACTER.test(term.charAt(0));
  const checkEnd = !matchInflections && WORD_CHARACTER.test(term.charAt(term.length - 1));
  for (let index = haystack.indexOf(term); index !== -1; index = haystack.indexOf(term, index + 1)) {
    if (checkStart && WORD_CHARACTER.test(haystack.charAt(index - 1))) continue;
    if (checkEnd && WORD_CHARACTER.test(haystack.charAt(index + term.length))) continue;
    return true;
  }
  return false;
}
