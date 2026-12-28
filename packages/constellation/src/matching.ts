import {
  DEFAULT_GLOSSARY_INFLECTION_RULES,
  EMPTY_GLOSSARY,
  type GlossaryEntryFlags,
  type GlossaryInflectionRules,
  selectGlossaryForText,
} from "@cloudflare/polystella-core";
import { SHARED, type Scope, type Workspace, glossaryInflectionRules, languageOf, sourceLocaleOf } from "./model.js";

/** PolyStella's built-in inflection rules are English, so examples fall back to it. */
export const EXAMPLE_SOURCE_LOCALE = "en";

/** What live examples match with: the source locale and the inflection rules PolyStella would get. */
export interface ExampleRules {
  sourceLocale: string;
  inflectionRules: GlossaryInflectionRules;
}

const BUILT_IN_ONLY: ExampleRules = { sourceLocale: EXAMPLE_SOURCE_LOCALE, inflectionRules: {} };

/** The view's source language (in shared layers, the one every project shares, else English) and `ws`'s rules. */
export function exampleRules(ws: Pick<Workspace, "projects" | "inflections">, view: Pick<Scope, "project" | "source">): ExampleRules {
  // Rules belong to a language, so pt-BR and pt-PT projects share Portuguese examples.
  const project = ws.projects[view.project];
  const languages =
    view.project === SHARED
      ? [...new Set(Object.values(ws.projects).map((p) => languageOf(p.sourceLocale)))]
      : [languageOf(project && sourceLocaleOf(project, view.source))];
  const [only] = languages;
  return {
    sourceLocale: languages.length === 1 && only ? only : EXAMPLE_SOURCE_LOCALE,
    inflectionRules: glossaryInflectionRules(ws.inflections),
  };
}

/** Whether PolyStella would send an entry with these flags for `text`: Core's own matcher, so examples can't drift from it. */
export function entryMatches(term: string, flags: GlossaryEntryFlags, text: string, rules: ExampleRules = BUILT_IN_ONLY): boolean {
  const glossary = { ...EMPTY_GLOSSARY, doNotTranslate: [{ term, ...flags }] };
  return selectGlossaryForText(glossary, text, rules).stats.sentTerms > 0;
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
function englishPlural(term: string): string {
  if (/[^aeiou]y$/i.test(term)) return `${term.slice(0, -1)}ies`;
  return /(?:s|x|z|ch|sh)$/i.test(term) ? `${term}es` : `${term}s`;
}

/**
 * Other forms of the term's last word to show: whole-word rules first, then English plurals for English,
 * then suffix rules with the longest ending first. Only candidates: Core decides whether each one counts.
 */
function otherForms(term: string, rules: ExampleRules): string[] {
  const lastWord = /[\p{L}\p{M}]+$/u.exec(term)?.[0];
  if (lastWord === undefined) return [];
  const language = languageOf(rules.sourceLocale);
  const own = Object.hasOwn(rules.inflectionRules, language) ? rules.inflectionRules[language] : undefined;
  const builtIn = Object.hasOwn(DEFAULT_GLOSSARY_INFLECTION_RULES, language) ? DEFAULT_GLOSSARY_INFLECTION_RULES[language] : undefined;
  const lowered = lastWord.toLowerCase();
  const before = term.slice(0, term.length - lastWord.length);
  const capitalised = (word: string) => (lastWord.charAt(0) !== lowered.charAt(0) ? word.charAt(0).toUpperCase() + word.slice(1) : word);
  const fromWords = (own?.words ?? builtIn?.words ?? [])
    .filter((group) => group.includes(lowered))
    .flatMap((group) => group.filter((word) => word !== lowered))
    .map((word) => before + capitalised(word));
  const fromSuffixes = [...(own?.suffixes ?? builtIn?.suffixes ?? [])]
    .filter(([ending]) => lowered.endsWith(ending))
    .sort((a, b) => b[0].length - a[0].length)
    .map(([ending, replacement]) => term.slice(0, term.length - ending.length) + replacement);
  return [...fromWords, ...(language === "en" ? [englishPlural(term)] : []), ...fromSuffixes];
}

/** What the "ignore capitalisation" and "match other forms" switches do to this term, checked with Core. */
export function matchExamples(
  term: string,
  flags: GlossaryEntryFlags,
  rules: ExampleRules = BUILT_IN_ONLY,
): { ignoreCase?: MatchExample; inflections?: MatchExample } {
  const example = (text: string | undefined): MatchExample | undefined =>
    text === undefined ? undefined : { text, matches: entryMatches(term, flags, text, rules) };
  const ignoreCase = example(otherCase(term));
  const forms = otherForms(term, rules);
  // Show a form the rules recognise when there is one, so turning the switch on shows it counting.
  const inflections = example(forms.find((form) => entryMatches(term, { ...flags, inflections: true }, form, rules)) ?? forms[0]);
  return { ...(ignoreCase ? { ignoreCase } : {}), ...(inflections ? { inflections } : {}) };
}
