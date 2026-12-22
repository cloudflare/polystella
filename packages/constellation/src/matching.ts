import { EMPTY_GLOSSARY, type GlossaryEntryFlags, selectGlossaryForText } from "@cloudflare/polystella-core";

/** Core has inflection rules for English out of the box; hosts add other languages in their own config. */
export const EXAMPLE_SOURCE_LOCALE = "en";

/** Whether PolyStella would send an entry with these flags for `text`: Core's own matcher, so examples can't drift from it. */
export function entryMatches(term: string, flags: GlossaryEntryFlags, text: string, sourceLocale: string = EXAMPLE_SOURCE_LOCALE): boolean {
  const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: [{ term, ...flags }] };
  return selectGlossaryForText(glossary, text, { sourceLocale }).stats.sentTerms > 0;
}

/** A piece of source text, and whether PolyStella treats it as the entry's term. */
export interface MatchExample {
  text: string;
  matches: boolean;
}

/** The term with its capitalisation changed, or undefined when it has no letters whose case could change. */
function otherCase(term: string): string | undefined {
  const candidates = [term.toLowerCase(), term.charAt(0).toUpperCase() + term.slice(1).toLowerCase(), term.toUpperCase()];
  return candidates.find((candidate) => candidate !== term);
}

/** An English plural of the term's last word. */
function otherForm(term: string): string | undefined {
  if (!/\p{L}$/u.test(term)) return undefined;
  if (/[^aeiou]y$/i.test(term)) return `${term.slice(0, -1)}ies`;
  return /(?:s|x|z|ch|sh)$/i.test(term) ? `${term}es` : `${term}s`;
}

/** What the "ignore capitalisation" and "match other forms" switches do to this term, checked with Core. */
export function matchExamples(
  term: string,
  flags: GlossaryEntryFlags,
  sourceLocale: string = EXAMPLE_SOURCE_LOCALE,
): { ignoreCase?: MatchExample; inflections?: MatchExample } {
  const example = (text: string | undefined): MatchExample | undefined =>
    text === undefined ? undefined : { text, matches: entryMatches(term, flags, text, sourceLocale) };
  const ignoreCase = example(otherCase(term));
  const inflections = example(otherForm(term));
  return { ...(ignoreCase ? { ignoreCase } : {}), ...(inflections ? { inflections } : {}) };
}
