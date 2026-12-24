import type { GlossaryInflectionRules } from "./glossary.js";

// Term matching shared by glossary selection and the output check. Not exported from the package.

const WORD_CHARACTER = /[\p{L}\p{M}\p{N}]/u;

type Suffixes = ReadonlyArray<readonly [string, string]>;
type WordGroups = ReadonlyArray<ReadonlyArray<string>>;
export interface LanguageRules {
  suffixes: Suffixes;
  words: WordGroups;
}

/** Which ends of a term must sit at a word boundary: both, only the start, or neither (plain substring). */
export type Boundary = "word" | "start" | "none";

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ");
}

const languageCache = new Map<string, string>();

/** The language subtag of a BCP 47 tag, or "" for a malformed one. */
export function languageOf(locale: string | undefined): string {
  if (locale === undefined) return "";
  const cached = languageCache.get(locale);
  if (cached !== undefined) return cached;
  let language = "";
  try {
    language = new Intl.Locale(locale).language;
  } catch {
    // Malformed, so it has none.
  }
  languageCache.set(locale, language);
  return language;
}

/** The rules for `locale`'s language: each array `configured` sets replaces the built-in one. */
export function languageRules(
  locale: string | undefined,
  configured: GlossaryInflectionRules | undefined,
  builtIn: GlossaryInflectionRules,
): LanguageRules {
  const language = languageOf(locale);
  if (language === "") return { suffixes: [], words: [] };
  const fromBuiltIn = Object.hasOwn(builtIn, language) ? builtIn[language] : undefined;
  const fromConfig = configured !== undefined && Object.hasOwn(configured, language) ? configured[language] : undefined;
  return { suffixes: fromConfig?.suffixes ?? fromBuiltIn?.suffixes ?? [], words: fromConfig?.words ?? fromBuiltIn?.words ?? [] };
}

// A term ending in a digit or symbol, like "R2" or "C++", has no inflections. Rules change the term's last word.
export function inflectedForms(term: string, { suffixes, words }: LanguageRules): string[] {
  const lastWord = /[\p{L}\p{M}]+$/u.exec(term)?.[0];
  if (lastWord === undefined) return [];
  const fromSuffixes = suffixes
    .filter(([ending]) => ending === "" || term.slice(-ending.length).toLowerCase() === ending)
    .map(([ending, replacement]) => term.slice(0, term.length - ending.length) + replacement);
  // Whole words only, so a ["man", "men"] group leaves "human" alone.
  const lowered = lastWord.toLowerCase();
  const capitalised = lastWord.charAt(0) !== lowered.charAt(0);
  const before = term.slice(0, term.length - lastWord.length);
  const fromWords = words
    .filter((group) => group.includes(lowered))
    .flatMap((group) => group.filter((word) => word !== lowered))
    .map((word) => before + (capitalised ? word.charAt(0).toUpperCase() + word.slice(1) : word));
  const forms = [...fromSuffixes, ...fromWords];
  // An ALL CAPS last word also gets ALL CAPS forms ("POLICIES", "CHILDREN") next to the usual "APIs".
  const allCaps = lastWord.length > 1 && lastWord === lastWord.toUpperCase() && lastWord !== lowered;
  return allCaps ? [...forms, ...forms.map((form) => before + form.slice(before.length).toUpperCase())] : forms;
}

// shortcut: CJK and Thai sources have no spaces, so a source term next to another word still counts as bounded only by non-letters; add script-aware boundaries if a non-English source needs them.
function* termPositions(haystack: string, term: string, boundary: Boundary): Generator<number> {
  if (term.trim().length === 0) return;
  // A term edge that isn't a letter or digit, like ".NET" or "C++", is its own boundary.
  const checkStart = boundary !== "none" && WORD_CHARACTER.test(term.charAt(0));
  const checkEnd = boundary === "word" && WORD_CHARACTER.test(term.charAt(term.length - 1));
  for (let index = haystack.indexOf(term); index !== -1; index = haystack.indexOf(term, index + 1)) {
    if (checkStart && WORD_CHARACTER.test(haystack.charAt(index - 1))) continue;
    if (checkEnd && WORD_CHARACTER.test(haystack.charAt(index + term.length))) continue;
    yield index;
  }
}

export function termAppears(haystack: string, term: string, boundary: Boundary): boolean {
  return termPositions(haystack, term, boundary).next().done !== true;
}

/** Each distinct spelling of `term` in `haystack`, as `haystack` writes it. */
export function termSpellings(haystack: string, term: string, ignoreCase: boolean, boundary: Boundary): string[] {
  const spellings = new Set<string>();
  const searched = ignoreCase ? haystack.toLowerCase() : haystack;
  if (searched.length === haystack.length) {
    const needle = ignoreCase ? term.toLowerCase() : term;
    for (const index of termPositions(searched, needle, boundary)) spellings.add(haystack.slice(index, index + needle.length));
    return [...spellings];
  }
  // Lowercasing lengthened the text (İ becomes i + a combining dot), so map each match back to where it came from.
  const { lowered, from } = lowercaseWithOffsets(haystack);
  const needle = lowercaseWithOffsets(term).lowered;
  for (const index of termPositions(lowered, needle, boundary)) {
    spellings.add(haystack.slice(from[index] ?? 0, from[index + needle.length] ?? haystack.length));
  }
  return [...spellings];
}

/** `text` lowercased one character at a time, with the offset in `text` each lowered position came from (plus the end). */
function lowercaseWithOffsets(text: string): { lowered: string; from: number[] } {
  let lowered = "";
  const from: number[] = [];
  let offset = 0;
  for (const char of text) {
    const lower = char.toLowerCase();
    for (let unit = 0; unit < lower.length; unit++) from.push(offset);
    lowered += lower;
    offset += char.length;
  }
  from.push(offset);
  return { lowered, from };
}
