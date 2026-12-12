/** Sends a style rule only when the batch text mentions one of `terms`, or `pattern` (a JS regex) matches it. */
export type StyleRuleCondition = { terms: string[] } | { pattern: string };

/** Categorized prose instruction applied throughout a translation. */
export interface StyleRule {
  category: string;
  instruction: string;
  example?: string;
  when?: StyleRuleCondition | undefined;
}

/** Optional switches on a term's object form. A flag left out takes its list's default from `GLOSSARY_ENTRY_FLAG_DEFAULTS`. */
export interface GlossaryEntryFlags {
  /** Match only the exact capitalisation. */
  matchCase?: boolean | undefined;
  /** Also match the term's plural forms, by the source language's plural rules. On for preferred translations, off for doNotTranslate. */
  plurals?: boolean | undefined;
}

/** Every key of `GlossaryEntryFlags`, for validators and hashing; add new flags here too. */
export const GLOSSARY_ENTRY_FLAGS = ["matchCase", "plurals"] as const satisfies ReadonlyArray<keyof GlossaryEntryFlags>;

/** Each flag's value when an entry leaves it out, by list: `term` is doNotTranslate, `translation` is preferredTranslations. */
export const GLOSSARY_ENTRY_FLAG_DEFAULTS = {
  term: { matchCase: false, plurals: false },
  translation: { matchCase: false, plurals: true },
} as const satisfies Record<"term" | "translation", Record<keyof GlossaryEntryFlags, boolean>>;

/** Language code → `[ending, replacement]` pairs. `["y", "ies"]`: a term ending in "y" also matches with "ies" in its place. */
export type GlossaryPluralRules = Readonly<Record<string, ReadonlyArray<readonly [string, string]>>>;

/** Built-in plural rules. A `pluralRules` option entry for the same language replaces its rule. */
export const DEFAULT_GLOSSARY_PLURAL_RULES: GlossaryPluralRules = {
  en: [
    ["", "s"],
    ["", "es"],
    ["y", "ies"],
  ],
};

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

/** Whether a term's flag is on; a plain string or a flag left out gets `fallback`. */
export function entryFlag(entry: DoNotTranslateEntry | PreferredTranslation, flag: keyof GlossaryEntryFlags, fallback = false): boolean {
  return typeof entry === "string" ? fallback : (entry[flag] ?? fallback);
}

export const EMPTY_GLOSSARY: Glossary = {
  version: "",
  doNotTranslate: [],
  preferredTranslations: {},
  styleRules: [],
  notes: "",
};

export interface GlossaryMatchOptions {
  /**
   * Let any letters follow a term, so `Access` also matches "Accessibility" and German `Rechenzentrum` matches "Rechenzentrums".
   * Default: the term must end at a word boundary, or at one of its plural forms.
   */
  matchInflections?: boolean | undefined;
  /** BCP 47 tag of the text's language; picks the plural rule. Without one, or without a rule for it, terms match exactly. */
  sourceLocale?: string | undefined;
  /** Plural rules by language, replacing the built-in rule for each language listed. */
  pluralRules?: GlossaryPluralRules | undefined;
}

const PLURAL_RULE_LANGUAGE = /^[a-z]{2,3}$/;

/** Why `value` isn't valid `GlossaryPluralRules`, or `undefined` when it is. */
export function glossaryPluralRulesProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return "must be an object of language code → [ending, replacement] pairs";
  for (const [language, pairs] of Object.entries(value)) {
    if (!PLURAL_RULE_LANGUAGE.test(language)) return `key "${language}" must be a lowercase language code such as "en" or "es"`;
    if (!Array.isArray(pairs)) return `${language} must be an array of [ending, replacement] pairs`;
    for (const [index, pair] of pairs.entries()) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "string" ||
        typeof pair[1] !== "string" ||
        pair[1] === "" ||
        pair[0] !== pair[0].toLowerCase()
      ) {
        return `${language}[${index}] must be [ending, replacement]: two strings, the ending lowercase and the replacement non-empty`;
      }
    }
  }
  return undefined;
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
 * Keeps only the `doNotTranslate` terms and `preferredTranslations` whose source term, or a plural form when the entry's
 * `plurals` is on, appears in `text`: at word boundaries and case-insensitively unless the entry sets `matchCase`.
 * Style rules stay unless their `when` condition misses; notes always stay.
 */
export function selectGlossaryForText(
  glossary: Glossary,
  text: string,
  options: GlossaryMatchOptions = {},
): { glossary: Glossary; stats: GlossaryStats } {
  const spaced = collapseWhitespace(text);
  const lowered = spaced.toLowerCase();
  const matchInflections = options.matchInflections === true;
  // Prefix matching already covers suffix-only plurals, but not "policy" → "policies".
  const endings = pluralEndings(options).filter(([ending]) => !matchInflections || ending !== "");
  const appears = (term: string, matchCase = false, plurals = false): boolean => {
    const collapsed = collapseWhitespace(term);
    const forms = plurals ? [collapsed, ...pluralForms(collapsed, endings)] : [collapsed];
    return forms.some((form) =>
      matchCase ? termAppears(spaced, form, matchInflections) : termAppears(lowered, form.toLowerCase(), matchInflections),
    );
  };
  const { term: termDefaults, translation: translationDefaults } = GLOSSARY_ENTRY_FLAG_DEFAULTS;
  const doNotTranslate = glossary.doNotTranslate.filter((entry) =>
    appears(doNotTranslateTerm(entry), entryFlag(entry, "matchCase"), entryFlag(entry, "plurals", termDefaults.plurals)),
  );
  const preferred = Object.entries(glossary.preferredTranslations).filter(([source, target]) =>
    appears(source, entryFlag(target, "matchCase"), entryFlag(target, "plurals", translationDefaults.plurals)),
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

function pluralEndings({ sourceLocale, pluralRules }: GlossaryMatchOptions): ReadonlyArray<readonly [string, string]> {
  if (sourceLocale === undefined) return [];
  let language: string;
  try {
    language = new Intl.Locale(sourceLocale).language;
  } catch {
    return [];
  }
  const rules = { ...DEFAULT_GLOSSARY_PLURAL_RULES, ...pluralRules };
  return Object.hasOwn(rules, language) ? (rules[language] ?? []) : [];
}

// A term ending in a digit or symbol, like "R2" or "C++", has no plural.
function pluralForms(term: string, endings: ReadonlyArray<readonly [string, string]>): string[] {
  if (!/\p{L}$/u.test(term)) return [];
  return endings
    .filter(([ending]) => ending === "" || term.slice(-ending.length).toLowerCase() === ending)
    .map(([ending, replacement]) => term.slice(0, term.length - ending.length) + replacement);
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
