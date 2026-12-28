import { prose, type GlossaryCheckOptions } from "./glossary-check.js";
import { DEFAULT_GLOSSARY_INFLECTION_RULES, doNotTranslateTerm, entryFlag, preferredTranslationTexts, type Glossary } from "./glossary.js";
import { inflectedForms, languageOf, languageRules } from "./glossary-match.js";

// Finds a reply that is still the source text. Not exported from the package.

/** For a person: it says what to do when the text is right as it is. */
export const UNTRANSLATED_REASON =
  "this is still the source text; if it should stay the same, add its words to the glossary's do-not-translate list";

/** What the model is told instead, so it isn't offered a way out. */
export const UNTRANSLATED_CORRECTION = "this is still the source text; translate it";

const MIN_ORDINARY_WORDS = 3;

/** Languages so close that a whole sentence can rightly be the same in both. */
const NEAR_LANGUAGES = [
  ["da", "nb", "nn", "no"],
  ["cs", "sk"],
  ["bs", "hr", "sr"],
  ["id", "ms"],
];

/** An end mark of any script, and the quotes, brackets, emphasis or emoji that can follow it. */
const SENTENCE_END = /\p{Sentence_Terminal}[^\p{L}\p{N}\p{Sentence_Terminal}]*$/u;

/** Letters of scripts written without spaces between words; this many count as one word. */
const UNSPACED_LETTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;
const UNSPACED_LETTERS_PER_WORD = 3;

/** A run of letters that isn't part of a path, address, flag, identifier, `{placeholder}` or hyphenated name. */
const WORD = /(?<![\p{L}\p{M}\p{N}_./@{-])[\p{L}\p{M}'’]{2,}(?![\p{L}\p{M}\p{N}_/@]|[.-]\p{L})/gu;

/**
 * Tells whether a translation is its source but for case, spaces and punctuation, when the source ends like a sentence
 * and has at least three ordinary lowercase words. Shorter texts and names are often rightly the same, so they never count.
 */
export function createUntranslatedCheck(
  glossary: Glossary,
  options: GlossaryCheckOptions,
): (source: string, translation: string) => boolean {
  if (mayShareSentences(options.sourceLocale, options.targetLocale)) return () => false;
  // Read once, and only when a text did come back unchanged: a glossary can have thousands of entries.
  let terms: KeptTerms | undefined;
  return (source, translation) => {
    const text = prose(source).normalize();
    if (!SENTENCE_END.test(text) || lettersAndDigits(text) !== lettersAndDigits(prose(translation))) return false;
    if (ordinaryWords(text) < MIN_ORDINARY_WORDS) return false;
    terms ??= keptTerms(glossary, options);
    return ordinaryWords(withoutKeptTerms(text, terms)) >= MIN_ORDINARY_WORDS;
  };
}

/** Also true for a malformed locale, whose language can't be told. */
function mayShareSentences(sourceLocale: string, targetLocale: string): boolean {
  const source = languageOf(sourceLocale);
  const target = languageOf(targetLocale);
  if (source === "" || target === "" || source === target) return true;
  return NEAR_LANGUAGES.some((group) => group.includes(source) && group.includes(target));
}

function lettersAndDigits(text: string): string {
  return text
    .normalize()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, "");
}

/** Words without a capital, so names don't count. In scripts without capitals, every word does. */
function ordinaryWords(text: string): number {
  const unspaced = text.match(UNSPACED_LETTER)?.length ?? 0;
  const spaced = text.replace(UNSPACED_LETTER, " ").match(WORD) ?? [];
  return Math.floor(unspaced / UNSPACED_LETTERS_PER_WORD) + spaced.filter((word) => !/\p{Lu}/u.test(word)).length;
}

/** The words of each term that stays as it is, by the term's first word. */
type KeptTerms = ReadonlyMap<string, string[][]>;

/** Each letter of a script without spaces is a word of its own, so a term is found inside a sentence there too. */
const LISTED_WORD = new RegExp(`${UNSPACED_LETTER.source}|(?:(?!${UNSPACED_LETTER.source})[\\p{L}\\p{M}\\p{N}])+`, "gu");

const wordsIn = (text: string) =>
  Array.from(text.matchAll(LISTED_WORD), ({ 0: word, index }) => ({
    word: word.toLowerCase(),
    start: index,
    end: index + word.length,
  }));

/** The terms that must not be translated and those with a preferred translation equal to the term itself. */
function keptTerms(glossary: Glossary, { sourceLocale, inflectionRules }: GlossaryCheckOptions): KeptTerms {
  const rules = languageRules(sourceLocale, inflectionRules, DEFAULT_GLOSSARY_INFLECTION_RULES);
  const kept = [
    ...glossary.doNotTranslate.map((entry) => ({ term: doNotTranslateTerm(entry), entry })),
    ...Object.entries(glossary.preferredTranslations)
      .filter(([term, entry]) => preferredTranslationTexts(entry).some((rendering) => rendering.toLowerCase() === term.toLowerCase()))
      .map(([term, entry]) => ({ term, entry })),
  ];
  const byFirstWord = new Map<string, string[][]>();
  for (const { term, entry } of kept) {
    for (const form of entryFlag(entry, "inflections") ? [term, ...inflectedForms(term, rules)] : [term]) {
      const words = wordsIn(prose(form).normalize()).map(({ word }) => word);
      const [first] = words;
      if (first === undefined) continue;
      const sameStart = byFirstWord.get(first);
      if (sameStart) sameStart.push(words);
      else byFirstWord.set(first, [words]);
    }
  }
  return byFirstWord;
}

/**
 * Compared word by word, so markup and punctuation inside a listed sentence make no difference. Each kept word becomes a
 * capital, which never counts: a gap would turn the rest of a hyphenated name into an ordinary word.
 */
function withoutKeptTerms(text: string, terms: KeptTerms): string {
  const words = wordsIn(text);
  let rest = "";
  let copied = 0;
  let keptUntil = 0;
  for (const [index, { word, start, end }] of words.entries()) {
    for (const term of terms.get(word) ?? []) {
      if (index + term.length > keptUntil && term.every((part, offset) => words[index + offset]?.word === part)) {
        keptUntil = index + term.length;
      }
    }
    if (index >= keptUntil) continue;
    rest += `${text.slice(copied, start)}X`;
    copied = end;
  }
  return rest + text.slice(copied);
}
