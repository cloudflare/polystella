import { DEFAULT_GLOSSARY_INFLECTION_RULES, glossaryInflectionRulesProblem } from "@cloudflare/polystella-core";
import { INFLECTION_SCOPE, type InflectionRules, type Workspace, languageOf, sourceLabel, sourceLocaleOf } from "../../src/index.js";
import { parseEntity } from "../../src/server/parse.js";

/** Languages people may want rules for: every locale and source locale projects and their sources use, plus any that already has rules. */
export const inflectionLanguages = (ws: Pick<Workspace, "projects" | "inflections">): string[] =>
  [
    ...new Set([
      ...Object.values(ws.projects).flatMap((p) => [...p.locales, p.sourceLocale, ...p.sources.map((s) => s.sourceLocale)].map(languageOf)),
      ...ws.inflections.map((r) => r.language),
    ]),
  ]
    .filter(Boolean)
    .sort();

/** What is written in a language: a project's name when all its content sources are, else each source that is. */
export const writtenIn = (ws: Pick<Workspace, "projects" | "inflections">, language: string): string[] =>
  Object.values(ws.projects).flatMap((p) => {
    const sources = p.sources.filter((s) => languageOf(sourceLocaleOf(p, s.id)) === language);
    return sources.length === p.sources.length ? [p.name] : sources.map((s) => sourceLabel(p, s.id));
  });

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
    const [ending, replacement] = parts.map((part) => part.trim()) as [string, string];
    if (replacement === "") return { error: `Line ${i + 1}: give what replaces the ending, such as "y → ies".` };
    if (ending !== ending.toLowerCase()) return { error: `Line ${i + 1}: write the ending in lowercase; it matches any capitalisation.` };
    suffixes.push([ending, replacement]);
  }
  return { value: suffixes };
}

export const parseWords = (text: string): string[][] =>
  text
    .split("\n")
    .map((line) => [
      ...new Set(
        line
          .split(",")
          .map((word) => word.trim())
          .filter(Boolean),
      ),
    ])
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
  const repeated = (words ?? []).flat().find((word, i, all) => all.indexOf(word) !== i);
  if (repeated !== undefined) return { error: `“${repeated}” is in more than one whole-word rule; put all its forms on one line.` };
  const value = { language, scope: INFLECTION_SCOPE, ...lists };
  const problem = glossaryInflectionRulesProblem({ [language]: lists });
  if (problem) return { error: readable(problem) };
  try {
    // The server's size limits too, so a save it would refuse never leaves the form.
    parseEntity({ kind: "inflection", value });
  } catch (e) {
    return { error: readable(e instanceof Error ? e.message : String(e)) };
  }
  return { value };
}

/** PolyStella names a rule as "en.words[1] …"; people see lists and rules. */
function readable(problem: string): string {
  const at = /^[^.\s]+\.(suffixes|words)(?:\[(\d+)\])? (.*)$/s.exec(problem);
  if (!at) return problem;
  const rule = at[2] === undefined ? "" : `, rule ${Number(at[2]) + 1}`;
  return `${at[1] === "words" ? "Whole-word" : "Suffix"} rules${rule}: ${at[3]}`;
}
