import { prose, sourceSpellings, type GlossaryCheckOptions } from "./glossary-check.js";
import { doNotTranslateTerm, preferredTranslationTexts, selectGlossaryForText, type Glossary } from "./glossary.js";
import { languageOf } from "./glossary-match.js";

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

/** An end mark of any script, and the quotes, brackets and emphasis that can follow it. */
const SENTENCE_END = /\p{Sentence_Terminal}[\p{Pe}\p{Pf}\p{Pi}"'*_\s]*$/u;

/** Letters of scripts written without spaces between words; this many count as one word. */
const UNSPACED_LETTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;
const UNSPACED_LETTERS_PER_WORD = 3;

/** A run of letters that isn't part of a path, address, flag, identifier, `{placeholder}` or hyphenated name. */
const WORD = /(?<![\p{L}\p{M}\p{N}_./@{-])[\p{L}\p{M}'’]{2,}(?![\p{L}\p{M}\p{N}_/@]|[.-]\p{L})/gu;

/**
 * True when `translation` is `source` but for case, spaces and punctuation, and `source` ends like a sentence and has at
 * least three ordinary lowercase words. Shorter texts and names are often rightly the same, so they never count.
 */
export function isUntranslated(source: string, translation: string, glossary: Glossary, options: GlossaryCheckOptions): boolean {
  if (mayShareSentences(options.sourceLocale, options.targetLocale)) return false;
  const text = prose(source);
  if (!SENTENCE_END.test(text) || lettersAndDigits(text) !== lettersAndDigits(prose(translation))) return false;
  return ordinaryWords(text) >= MIN_ORDINARY_WORDS && ordinaryWords(withoutKeptTerms(text, glossary, options)) >= MIN_ORDINARY_WORDS;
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

/** `text` without the terms that must not be translated and those whose preferred translation is the term itself. */
function withoutKeptTerms(text: string, glossary: Glossary, options: GlossaryCheckOptions): string {
  const used = selectGlossaryForText(glossary, text, options).glossary;
  const kept = [
    ...used.doNotTranslate.map((entry) => ({ term: doNotTranslateTerm(entry), entry })),
    ...Object.entries(used.preferredTranslations)
      .filter(([term, entry]) => preferredTranslationTexts(entry).some((rendering) => rendering.toLowerCase() === term.toLowerCase()))
      .map(([term, entry]) => ({ term, entry })),
  ];
  // The longest first, so a term inside another one doesn't leave the rest of it behind.
  return kept
    .flatMap(({ term, entry }) => sourceSpellings(text, term, entry, options))
    .sort((a, b) => b.length - a.length)
    .reduce((rest, spelling) => rest.replaceAll(spelling, " "), text);
}
