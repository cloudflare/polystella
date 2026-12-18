import { collapseWhitespace, inflectedForms, languageRules, termAppears } from "./glossary-match.js";

/** Sends a style rule only when the batch text mentions one of `terms`, or `pattern` (a JS regex) matches it. */
export type StyleRuleCondition = { terms: string[] } | { pattern: string };

/** Categorized prose instruction applied throughout a translation. */
export interface StyleRule {
  category: string;
  instruction: string;
  example?: string;
  when?: StyleRuleCondition | undefined;
}

/** Optional switches on a term's object form. A flag left out takes its default; read flags with `entryFlag`. */
export interface GlossaryEntryFlags {
  /** Match the source term in any capitalisation, and let a preferred translation's capitalisation fit the sentence. Default false. */
  ignoreCase?: boolean | undefined;
  /** Also match the term's other forms from the source language's inflection rules, and let a preferred translation inflect. Default false. */
  inflections?: boolean | undefined;
  /**
   * What the output check does when a translation misses this entry: true warns and keeps the translation, false rejects
   * it and asks the model again. Default: the entry's `inflections` value.
   */
  warnOnly?: boolean | undefined;
}

/** Every key of `GlossaryEntryFlags`, for validators and hashing; add new flags here too. */
export const GLOSSARY_ENTRY_FLAGS = ["ignoreCase", "inflections", "warnOnly"] as const satisfies ReadonlyArray<keyof GlossaryEntryFlags>;

// A function of the entry's other flags, so a flag's default can follow another flag.
const ENTRY_FLAG_DEFAULTS: Record<keyof GlossaryEntryFlags, (flags: GlossaryEntryFlags) => boolean> = {
  ignoreCase: () => false,
  inflections: () => false,
  // An inflected form is easy to miss, so entries that inflect only warn unless told otherwise.
  warnOnly: (flags) => entryFlag(flags, "inflections"),
};

/**
 * Inflection rules by language code, used for terms with `inflections` on.
 * `suffixes` are `[ending, replacement]` pairs: `["y", "ies"]` lets a term ending in "y" also match with "ies" in its place.
 * `words` are groups of forms of one word: `["child", "children"]` lets a term whose last word is one of them match the others.
 */
export type GlossaryInflectionRules = Readonly<
  Record<
    string,
    {
      suffixes?: ReadonlyArray<readonly [string, string]> | undefined;
      words?: ReadonlyArray<ReadonlyArray<string>> | undefined;
    }
  >
>;

/** Built-in inflection rules. An `inflectionRules` entry for the same language replaces each array it sets. */
export const DEFAULT_GLOSSARY_INFLECTION_RULES: GlossaryInflectionRules = {
  en: {
    suffixes: [
      ["", "s"],
      ["", "es"],
      ["y", "ies"],
    ],
  },
};

export type DoNotTranslateEntry = string | ({ term: string } & GlossaryEntryFlags);
/** One approved rendering, or several equally approved ones. */
export type PreferredTranslation = string | ({ translation: string | [string, ...string[]] } & GlossaryEntryFlags);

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

/** A preferred translation's approved renderings: one, or several equally approved ones. */
export function preferredTranslationTexts(value: PreferredTranslation): readonly string[] {
  const translation = typeof value === "string" ? value : value.translation;
  return typeof translation === "string" ? [translation] : translation;
}

/** Whether a term's flag is on. A plain string or a flag left out takes the flag's default. */
export function entryFlag(entry: string | GlossaryEntryFlags, flag: keyof GlossaryEntryFlags): boolean {
  const flags = typeof entry === "string" ? {} : entry;
  return flags[flag] ?? ENTRY_FLAG_DEFAULTS[flag](flags);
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
   * Let any letters follow a term or its inflected forms, so `Access` also matches "Accessibility" and German
   * `Rechenzentrum` matches "Rechenzentrums", whatever an entry's `inflections` flag says. Default: the term must end at a word boundary.
   */
  matchInflections?: boolean | undefined;
  /** BCP 47 tag of the text's language; picks the inflection rules. Without one, or without rules for it, terms match exactly. */
  sourceLocale?: string | undefined;
  /** Inflection rules by language, replacing each built-in array that a listed language sets. */
  inflectionRules?: GlossaryInflectionRules | undefined;
}

const INFLECTION_RULE_LANGUAGE = /^[a-z]{2,3}$/;
const SINGLE_WORD = /^[\p{L}\p{M}]+$/u;

/** Why `value` isn't valid `GlossaryInflectionRules`, or `undefined` when it is. */
export function glossaryInflectionRulesProblem(value: unknown): string | undefined {
  if (!isRecord(value)) return "must be an object of language code → { suffixes, words }";
  for (const [language, rule] of Object.entries(value)) {
    if (!INFLECTION_RULE_LANGUAGE.test(language)) return `key "${language}" must be a lowercase language code such as "en" or "es"`;
    if (!isRecord(rule)) return `${language} must be an object with suffixes and/or words, such as { suffixes: [["", "s"]] }`;
    const unknownKey = Object.keys(rule).find((key) => key !== "suffixes" && key !== "words");
    if (unknownKey !== undefined) return `${language}.${unknownKey} is not recognized; use suffixes or words`;
    const { suffixes = [], words = [] } = rule;
    if (!Array.isArray(suffixes)) return `${language}.suffixes must be an array of [ending, replacement] pairs`;
    for (const [index, pair] of suffixes.entries()) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        typeof pair[0] !== "string" ||
        typeof pair[1] !== "string" ||
        pair[1] === "" ||
        pair[0] !== pair[0].toLowerCase()
      ) {
        return `${language}.suffixes[${index}] must be [ending, replacement]: two strings, the ending lowercase and the replacement non-empty`;
      }
    }
    if (!Array.isArray(words)) return `${language}.words must be an array of word groups, such as [["child", "children"]]`;
    for (const [index, group] of words.entries()) {
      if (
        !Array.isArray(group) ||
        group.length < 2 ||
        !group.every((word) => typeof word === "string" && SINGLE_WORD.test(word) && word === word.toLowerCase())
      ) {
        return `${language}.words[${index}] must list at least two lowercase single words, such as ["child", "children"]`;
      }
    }
  }
  return undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/**
 * Keeps only the `doNotTranslate` terms and `preferredTranslations` whose source term, or an inflected form when the
 * entry's `inflections` is on, appears in `text` at word boundaries: in its exact capitalisation unless the entry sets `ignoreCase`.
 * Style rules stay unless their `when` condition misses; notes always stay.
 */
export function selectGlossaryForText(
  glossary: Glossary,
  text: string,
  options: GlossaryMatchOptions = {},
): { glossary: Glossary; stats: GlossaryStats } {
  const spaced = collapseWhitespace(text);
  const lowered = spaced.toLowerCase();
  const boundary = options.matchInflections === true ? "start" : "word";
  const rules = languageRules(options.sourceLocale, options.inflectionRules, DEFAULT_GLOSSARY_INFLECTION_RULES);
  // Prefix matching already covers suffixes that only add letters, but not "policy" → "policies".
  const suffixes = rules.suffixes.filter(([ending]) => boundary === "word" || ending !== "");
  const appears = (term: string, ignoreCase: boolean, inflections: boolean): boolean => {
    const collapsed = collapseWhitespace(term);
    const forms = inflections ? [collapsed, ...inflectedForms(collapsed, { suffixes, words: rules.words })] : [collapsed];
    return forms.some((form) => (ignoreCase ? termAppears(lowered, form.toLowerCase(), boundary) : termAppears(spaced, form, boundary)));
  };
  const entryAppears = (term: string, entry: DoNotTranslateEntry | PreferredTranslation): boolean =>
    appears(term, entryFlag(entry, "ignoreCase"), entryFlag(entry, "inflections"));
  const doNotTranslate = glossary.doNotTranslate.filter((entry) => entryAppears(doNotTranslateTerm(entry), entry));
  const preferred = Object.entries(glossary.preferredTranslations).filter(([source, target]) => entryAppears(source, target));
  // shortcut: patterns are trusted config and run without a time limit; sandbox them if glossaries ever come from untrusted users.
  const styleRules = glossary.styleRules.filter(
    ({ when }) =>
      when === undefined || ("terms" in when ? when.terms.some((term) => appears(term, true, false)) : new RegExp(when.pattern).test(text)),
  );
  const sentCharacters =
    doNotTranslate.reduce((total, entry) => total + doNotTranslateTerm(entry).length, 0) +
    preferred.reduce(
      (total, [source, target]) =>
        total + source.length + preferredTranslationTexts(target).reduce((length, rendering) => length + rendering.length, 0),
      0,
    );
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
