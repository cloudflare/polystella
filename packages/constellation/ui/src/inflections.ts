import { DEFAULT_GLOSSARY_INFLECTION_RULES, glossaryInflectionRulesProblem } from "@cloudflare/polystella-core";
import { INFLECTION_SCOPE, type InflectionRules, type Workspace, languageOf } from "../../src/index.js";

/** Languages people may want rules for: every project's locales and source locale, plus any that already has rules. */
export const inflectionLanguages = (ws: Workspace): string[] =>
  [
    ...new Set([
      ...Object.values(ws.projects).flatMap((p) => [...p.locales, p.sourceLocale].map(languageOf)),
      ...ws.inflections.map((r) => r.language),
    ]),
  ]
    .filter(Boolean)
    .sort();

/** PolyStella's own lists for a language, which a list left unset keeps. */
export function builtInRules(language: string): { suffixes?: [string, string][]; words?: string[][] } {
  const rules = Object.hasOwn(DEFAULT_GLOSSARY_INFLECTION_RULES, language) ? DEFAULT_GLOSSARY_INFLECTION_RULES[language] : undefined;
  return {
    ...(rules?.suffixes ? { suffixes: rules.suffixes.map(([ending, replacement]): [string, string] => [ending, replacement]) } : {}),
    ...(rules?.words ? { words: rules.words.map((group) => [...group]) } : {}),
  };
}

/** One suffix rule per line, "y → ies", with nothing before the arrow for an ending that only adds letters. */
export const suffixText = (suffixes: [string, string][]): string =>
  suffixes.map(([ending, replacement]) => (ending === "" ? `→ ${replacement}` : `${ending} → ${replacement}`)).join("\n");

/** One whole-word rule per line, its forms separated by commas. */
export const wordsText = (words: string[][]): string => words.map((group) => group.join(", ")).join("\n");

export type Parsed<T> = { value: T } | { error: string };

export function parseSuffixes(text: string): Parsed<[string, string][]> {
  const suffixes: [string, string][] = [];
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const parts = line.split(/→|->/);
    if (parts.length !== 2) return { error: `Line ${i + 1}: write a suffix rule as "ending → replacement", such as "y → ies".` };
    suffixes.push([(parts[0] ?? "").trim(), (parts[1] ?? "").trim()]);
  }
  return { value: suffixes };
}

export const parseWords = (text: string): string[][] =>
  text
    .split("\n")
    .map((line) =>
      line
        .split(",")
        .map((word) => word.trim())
        .filter(Boolean),
    )
    .filter((group) => group.length > 0);

/**
 * The entity to save for a language, `null` to delete it (every list keeps PolyStella's built-in one), or PolyStella's
 * reason the lists are invalid. `undefined` lists keep the built-in ones.
 */
export function inflectionEntity(
  language: string,
  suffixes: [string, string][] | undefined,
  words: string[][] | undefined,
): Parsed<InflectionRules | null> {
  if (!suffixes && !words) return { value: null };
  const lists = { ...(suffixes ? { suffixes } : {}), ...(words ? { words } : {}) };
  const problem = glossaryInflectionRulesProblem({ [language]: lists });
  return problem ? { error: problem } : { value: { language, scope: INFLECTION_SCOPE, ...lists } };
}
