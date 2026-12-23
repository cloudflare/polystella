import { DEFAULT_GLOSSARY_INFLECTION_RULES, type GlossaryEntryFlags, entryFlag } from "@cloudflare/polystella-core";
import { type ExampleRules, type MatchExample, languageOf, matchExamples } from "../../src/index.js";
import { languageName } from "./describe";

export type MatchingFlag = keyof GlossaryEntryFlags;

export interface MatchingSwitch {
  flag: MatchingFlag;
  label: string;
  on: boolean;
  /** Set when the switch isn't a choice of its own yet: it takes its value from another switch. */
  follows?: string;
  /** What the switch does for this entry, in plain words. */
  example: string;
  /** Extra detail worth reading when the switch is in this state. */
  hint?: string;
}

const quoted = (text: string): string => `“${text}”`;

const verdict = (found: MatchExample | undefined, term: string): string =>
  found
    ? `${quoted(found.text)} ${found.matches ? "counts as" : "doesn't count as"} ${quoted(term)}.`
    : term === ""
      ? "Type a term to see an example."
      : "There's no example for this term.";

/**
 * The three matching switches for one entry, each with an example computed by Core's own matcher.
 * `kind` only changes the wording: a Do not translate term is kept as written, a preferred translation is used.
 */
export function matchingSwitches(term: string, flags: GlossaryEntryFlags, kind: "dnt" | "term", rules: ExampleRules): MatchingSwitch[] {
  const examples = term.trim() === "" ? {} : matchExamples(term.trim(), flags, rules);
  const language = languageOf(rules.sourceLocale);
  const hasRules = [rules.inflectionRules, DEFAULT_GLOSSARY_INFLECTION_RULES].some((r) => Object.hasOwn(r, language));
  const warnOnly = entryFlag(flags, "warnOnly");
  const inflections = entryFlag(flags, "inflections");
  const missed = kind === "dnt" ? "changes the term" : "doesn't use the preferred translation";
  return [
    {
      flag: "ignoreCase",
      label: "Ignore capitalisation",
      on: entryFlag(flags, "ignoreCase"),
      example: verdict(examples.ignoreCase, term.trim()),
    },
    {
      flag: "inflections",
      label: "Match other forms",
      on: inflections,
      example: verdict(examples.inflections, term.trim()),
      hint: hasRules
        ? `Uses the ${languageName(language)} inflection rules, which you can change under Inflection rules.`
        : `There are no ${languageName(language)} inflection rules yet; add them under Inflection rules.`,
    },
    {
      flag: "warnOnly",
      label: "Warn instead of retrying",
      on: warnOnly,
      ...(flags.warnOnly === undefined ? { follows: "Match other forms" } : {}),
      example: warnOnly
        ? `If a translation ${missed}, PolyStella keeps it and shows a warning.`
        : `If a translation ${missed}, PolyStella asks the model again.`,
      ...(!warnOnly && inflections
        ? { hint: "It still only warns when it can't be sure, such as when it has no rules for the target language." }
        : {}),
    },
  ];
}
