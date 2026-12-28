import {
  DEFAULT_GLOSSARY_INFLECTION_RULES,
  doNotTranslateTerm,
  entryFlag,
  preferredTranslationTexts,
  selectGlossaryForText,
  type DoNotTranslateEntry,
  type Glossary,
  type GlossaryInflectionRules,
  type PreferredTranslation,
} from "./glossary.js";
import {
  collapseWhitespace,
  inflectedForms,
  languageOf,
  languageRules,
  termAppears,
  termSpellings,
  type Boundary,
  type LanguageRules,
} from "./glossary-match.js";
import type { Segment } from "./segment.js";

// Checks a translation against the glossary entries its source uses. Not exported from the package.

export interface GlossaryCheckOptions {
  sourceLocale: string;
  targetLocale: string;
  matchInflections?: boolean | undefined;
  inflectionRules?: GlossaryInflectionRules | undefined;
}

/** What one translation got wrong: `reject` asks the model again, `warn` keeps the translation. */
export interface GlossaryProblems {
  reject: string[];
  warn: string[];
}

// Not prose: link targets and URLs (left unmasked in `.mdx` text), `{{name}}` tokens (`{{ps_1}}` for masked markup) and
// tags such as MDX's `<ph id="1">`. A term only there, or in a code span, needs no rendering.
const NOT_PROSE = /\]\([^()\s]*(?:\s+"[^"]*")?\)|\b(?:https?:\/\/|mailto:)[^\s<>()]+|\{\{[^{}]*\}\}|<\/?[A-Za-z][^<>]*>/g;
/** What a reader reads as words, on one line. */
export const prose = (text: string): string => collapseWhitespace(blankCodeSpans(text).replace(NOT_PROSE, " "));

/** Blanks each code span: a backtick run up to the next run of the same length, as Markdown reads it, in linear time. */
function blankCodeSpans(text: string): string {
  const runs = Array.from(text.matchAll(/`+/g), (match) => ({ start: match.index, end: match.index + match[0].length }));
  // Run indices by length, read front to back, so each closing run is found without rescanning.
  const byLength = new Map<number, { indices: number[]; next: number }>();
  for (const [index, { start, end }] of runs.entries()) {
    const same = byLength.get(end - start);
    if (same === undefined) byLength.set(end - start, { indices: [index], next: 0 });
    else same.indices.push(index);
  }
  let blanked = "";
  let copied = 0;
  for (let index = 0; index < runs.length; index += 1) {
    const open = runs[index];
    const same = open === undefined ? undefined : byLength.get(open.end - open.start);
    if (open === undefined || same === undefined) continue;
    while ((same.indices[same.next] ?? Infinity) <= index) same.next += 1;
    const closeIndex = same.indices[same.next];
    const close = closeIndex === undefined ? undefined : runs[closeIndex];
    if (closeIndex === undefined || close === undefined) continue;
    blanked += `${text.slice(copied, open.start)} `;
    copied = close.end;
    index = closeIndex;
  }
  return blanked + text.slice(copied);
}

// Scripts written without spaces between words, plus Arabic and Hebrew, which attach small words and pronouns to a
// word (والكتاب). A word boundary can't be told there without a dictionary, so a term counts wherever its text appears.
const SUBSTRING_LANGUAGES = new Set(["ja", "zh", "th", "km", "lo", "my", "ar", "he"]);

/** How a translation in `targetLocale` is searched for a term: the one place that knows about scripts. */
function outputBoundary(targetLocale: string): Boundary {
  const language = languageOf(targetLocale);
  if (SUBSTRING_LANGUAGES.has(language)) return "none";
  // Korean attaches particles to the end of a word (설정을), so only the start needs a boundary.
  if (language === "ko") return "start";
  return "word";
}

interface EntryCheck {
  term: string;
  entry: DoNotTranslateEntry | PreferredTranslation;
  /** Approved renderings; undefined for a do-not-translate term. */
  renderings: readonly string[] | undefined;
}

/**
 * For each answered segment, the preferred translations whose source term it uses but whose rendering (or, with
 * `inflections`, a target-language form of one) its translation lacks, and the do-not-translate terms whose exact source
 * spelling the translation lacks (a target-language form of it doesn't count). Segments without problems are left out.
 */
export function checkGlossaryOutput(
  glossary: Glossary,
  segments: readonly Segment[],
  translations: ReadonlyMap<string, string>,
  options: GlossaryCheckOptions,
): Map<string, GlossaryProblems> {
  const problems = new Map<string, GlossaryProblems>();
  const answered = segments.filter(({ id }) => translations.has(id));
  if (answered.length === 0) return problems;
  // One pass over the whole glossary, then each segment only against the entries the text uses.
  const used = selectGlossaryForText(glossary, answered.map(({ text }) => text).join("\n"), options).glossary;
  const checks: EntryCheck[] = [
    ...used.doNotTranslate.map((entry) => ({ term: doNotTranslateTerm(entry), entry, renderings: undefined })),
    ...Object.entries(used.preferredTranslations).map(([term, entry]) => ({ term, entry, renderings: preferredTranslationTexts(entry) })),
  ];
  if (checks.length === 0) return problems;
  const sourceRules = languageRules(options.sourceLocale, options.inflectionRules, DEFAULT_GLOSSARY_INFLECTION_RULES);
  const targetRules = languageRules(options.targetLocale, options.inflectionRules, DEFAULT_GLOSSARY_INFLECTION_RULES);
  const targetHasRules = targetRules.suffixes.length > 0 || targetRules.words.length > 0;
  const scriptBoundary = outputBoundary(options.targetLocale);

  for (const segment of answered) {
    const source = prose(segment.text);
    const output = prose(translations.get(segment.id) ?? "");
    const loweredOutput = output.toLowerCase();
    const found: GlossaryProblems = { reject: [], warn: [] };
    for (const { term, entry, renderings } of checks) {
      const match = sourceMatch(source, term, entry, sourceRules, options.matchInflections === true);
      if (match === undefined) continue;
      const inflections = entryFlag(entry, "inflections");
      // A loose source match ("Access" in "Accessibility") may sit inside a longer word in the translation too.
      const boundary = match.loose && scriptBoundary === "word" ? "start" : scriptBoundary;
      let missing: string[];
      if (renderings === undefined) {
        // Kept exactly as the source wrote it, whatever `ignoreCase` or `inflections` let the source match.
        missing = match.spellings
          .filter((spelling) => !termAppears(output, spelling, boundary))
          .map((spelling) => `"${spelling}" must stay exactly as written`);
      } else {
        const ignoreCase = entryFlag(entry, "ignoreCase");
        const present = renderings
          .map(collapseWhitespace)
          .flatMap((rendering) => (inflections ? [rendering, ...inflectedForms(rendering, targetRules)] : [rendering]))
          .some((form) => (ignoreCase ? termAppears(loweredOutput, form.toLowerCase(), boundary) : termAppears(output, form, boundary)));
        const wanted =
          renderings.length === 1 ? `"${renderings[0]}"` : `one of ${renderings.map((rendering) => `"${rendering}"`).join(", ")}`;
        missing = present ? [] : [`"${term}" must be translated as ${wanted}${inflections ? " (or an inflected form)" : ""}`];
      }
      if (missing.length === 0) continue;
      // Warn even with `warnOnly: false` when the check can't be sure: a loose match may not be the entry at all, and
      // with no target rules it can't read word forms, so it can't tell an expected form from a do-not-translate term
      // the model inflected anyway.
      const warn = entryFlag(entry, "warnOnly") || match.loose || (inflections && !targetHasRules);
      (warn ? found.warn : found.reject).push(...missing);
    }
    if (found.reject.length > 0 || found.warn.length > 0) problems.set(segment.id, found);
  }
  return problems;
}

/** Every spelling of the entry in `spaced`, as `sourceMatch` finds them. */
export function sourceSpellings(
  spaced: string,
  term: string,
  entry: DoNotTranslateEntry | PreferredTranslation,
  { sourceLocale, inflectionRules, matchInflections }: GlossaryCheckOptions,
): string[] {
  const rules = languageRules(sourceLocale, inflectionRules, DEFAULT_GLOSSARY_INFLECTION_RULES);
  return sourceMatch(spaced, term, entry, rules, matchInflections === true)?.spellings ?? [];
}

/** The entry's spellings in `spaced` (already whitespace-collapsed), or undefined when it isn't there; `loose` when only `matchInflections` found it. */
function sourceMatch(
  spaced: string,
  term: string,
  entry: DoNotTranslateEntry | PreferredTranslation,
  rules: LanguageRules,
  matchInflections: boolean,
): { spellings: string[]; loose: boolean } | undefined {
  const collapsed = collapseWhitespace(term);
  const ignoreCase = entryFlag(entry, "ignoreCase");
  const forms = entryFlag(entry, "inflections") ? [collapsed, ...inflectedForms(collapsed, rules)] : [collapsed];
  const spellingsAt = (boundary: Boundary): string[] => [
    ...new Set(forms.flatMap((form) => termSpellings(spaced, form, ignoreCase, boundary))),
  ];
  const exact = spellingsAt("word");
  if (exact.length > 0) return { spellings: exact, loose: false };
  const loose = matchInflections ? spellingsAt("start") : [];
  return loose.length > 0 ? { spellings: loose, loose: true } : undefined;
}
