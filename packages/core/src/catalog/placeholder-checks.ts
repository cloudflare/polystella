import {
  isLiteralElement,
  isPluralElement,
  isSelectElement,
  TYPE,
  type MessageFormatElement,
  type PluralElement,
  type SelectElement,
} from "@formatjs/icu-messageformat-parser";

import { pluralCategories } from "./locale-tags.js";
import { argumentKinds, placeholderText, walk, type MessageSyntax } from "./message.js";

/** Fewest and most times a placeholder is written in one rendering of a message, across plural/select branches. */
type Occurrences = readonly [min: number, max: number];

type CountedBranch = (node: PluralElement | SelectElement, key: string) => boolean;

// `%{name}` and numbered component tags (`<0>`, `</0>`, `<1/>`). Prose such as `100%`, `{braces}` or `a < b` never matches.
const TEXT_PLACEHOLDER_RE = /%\{[\p{L}\p{N}_]+\}|<\/\d+>|<\d+\s*\/?>/gu;

/** `true` when `text` has a `%{name}` placeholder or a numbered tag. */
export function hasTextPlaceholder(text: string): boolean {
  return text.search(TEXT_PLACEHOLDER_RE) !== -1;
}

/** `text` without its `%{name}` placeholders, which the app fills in after formatting. */
export function withoutPercentPlaceholders(text: string): string {
  return text.replace(/%\{[\p{L}\p{N}_]+\}/gu, "");
}

/**
 * Placeholders the translation writes a different number of times than the source, `%{name}` and
 * numbered tags it lost or added, and tags it pairs or nests differently. Reordering is allowed. Names
 * missing on either side and plural/select placeholders are left to the caller's name and branch checks.
 */
export function placeholderCountProblems(
  source: readonly MessageFormatElement[],
  translation: readonly MessageFormatElement[],
  targetTag: string,
  syntax: MessageSyntax,
): string[] {
  const named = new Set(
    [...argumentKinds(source).keys(), ...argumentKinds(translation).keys()].map((name) => placeholderText(name, syntax)),
  );
  const branching = new Set<string>();
  const sourceBranches = new Set<string>();
  for (const ast of [source, translation]) {
    walk(ast, (node) => {
      if (!isPluralElement(node) && !isSelectElement(node)) return;
      branching.add(placeholderText(node.value, syntax));
      if (ast === source) for (const key of Object.keys(node.options)) sourceBranches.add(`${node.value}\u0000${key}`);
    });
  }
  // Count only branches the target renders: not `one` from an English source in Japanese, nor a `=0` the translation added.
  const cardinal = pluralCategories(targetTag);
  const ordinal = pluralCategories(targetTag, "ordinal");
  const targetUses: CountedBranch = (node, key) =>
    !isPluralElement(node) || key.startsWith("=") || (node.pluralType === "ordinal" ? ordinal : cardinal).includes(key);
  const expected = occurrences(source, syntax, targetUses);
  const translationUses: CountedBranch = (node, key) =>
    targetUses(node, key) && (!key.startsWith("=") || sourceBranches.has(`${node.value}\u0000${key}`));
  const actual = occurrences(translation, syntax, translationUses);
  const counts = (key: string): string => `${expected.get(key) ?? [0, 0]}/${actual.get(key) ?? [0, 0]}`;
  const problems: string[] = [];
  let tagCountsDiffer = false;
  for (const key of new Set([...expected.keys(), ...actual.keys()])) {
    if (branching.has(key)) continue;
    const from = expected.get(key) ?? [0, 0];
    const to = actual.get(key) ?? [0, 0];
    if (from[0] === to[0] && from[1] === to[1]) continue;
    if (key.startsWith("<")) tagCountsDiffer = true;
    // A tag pair lost or added together is reported once, as `<0>…</0>`.
    const index = /^<\/?(\d+)>$/.exec(key)?.[1];
    const pairChanged = index !== undefined && counts(`<${index}>`) === counts(`</${index}>`);
    if (pairChanged && key.startsWith("</")) continue;
    const shown = pairChanged ? `<${index}>…</${index}>` : key;
    if (from[1] > 0 && to[1] > 0) problems.push(`${shown} appears ${times(from)} in the source but ${times(to)} in the translation`);
    else if (!named.has(key)) problems.push(to[1] === 0 ? `missing ${shown}` : `${shown} is not in the source`);
  }
  if (!tagCountsDiffer) problems.push(...tagNestingProblems(tagsInOrder(source, targetUses), tagsInOrder(translation, translationUses)));
  return problems;
}

function occurrences(nodes: readonly MessageFormatElement[], syntax: MessageSyntax, counted: CountedBranch): Map<string, Occurrences> {
  const counts = new Map<string, Occurrences>();
  const add = (key: string, [min, max]: Occurrences): void => {
    const [totalMin, totalMax] = counts.get(key) ?? [0, 0];
    counts.set(key, [totalMin + min, totalMax + max]);
  };
  for (const node of nodes) {
    if (isLiteralElement(node)) {
      for (const token of textPlaceholders(node.value)) add(token, [1, 1]);
    } else if (isPluralElement(node) || isSelectElement(node)) {
      const branches = Object.entries(node.options)
        .filter(([key]) => counted(node, key))
        .map(([, option]) => occurrences(option.value, syntax, counted));
      for (const key of new Set(branches.flatMap((branch) => [...branch.keys()]))) {
        const ranges = branches.map((branch) => branch.get(key) ?? [0, 0]);
        add(key, [Math.min(...ranges.map(([min]) => min)), Math.max(...ranges.map(([, max]) => max))]);
      }
    } else if (node.type === TYPE.argument || node.type === TYPE.number || node.type === TYPE.date || node.type === TYPE.time) {
      add(placeholderText(node.value, syntax), [1, 1]);
    }
  }
  return counts;
}

function textPlaceholders(text: string): string[] {
  return [...text.matchAll(TEXT_PLACEHOLDER_RE)].map(([match]) => match.replace(/\s+/g, ""));
}

function times([min, max]: Occurrences): string {
  return min === max ? `${min} ${min === 1 ? "time" : "times"}` : `${min} to ${max} times`;
}

function tagNestingProblems(sourceTags: readonly string[], translationTags: readonly string[]): string[] {
  const expected = tagPlacement(sourceTags);
  // Tags that don't pair up in the source are checked by count only.
  if (typeof expected === "string") return [];
  const actual = tagPlacement(translationTags);
  if (typeof actual === "string") return [actual];
  const problems: string[] = [];
  for (const [tag, parents] of expected) {
    const placed = actual.get(tag);
    if (placed !== undefined && placed.size === parents.size && [...parents].every((parent) => placed.has(parent))) continue;
    const where = [...parents].map((parent) => (parent === "" ? "outside any tag" : `inside ${parent}…${closingTag(parent)}`));
    problems.push(`${tag} must be ${where.join(" or ")}, as in the source`);
  }
  return problems;
}

/** Numbered tags in text order, from the branches `counted` keeps. */
function tagsInOrder(nodes: readonly MessageFormatElement[], counted: CountedBranch): string[] {
  return nodes.flatMap((node) => {
    if (isLiteralElement(node)) return textPlaceholders(node.value).filter((token) => token.startsWith("<"));
    if (!isPluralElement(node) && !isSelectElement(node)) return [];
    return Object.entries(node.options)
      .filter(([key]) => counted(node, key))
      .flatMap(([, option]) => tagsInOrder(option.value, counted));
  });
}

/** The open tags around each numbered tag (`""` for none), or the first pairing problem. */
function tagPlacement(tags: readonly string[]): Map<string, Set<string>> | string {
  const open: string[] = [];
  const placement = new Map<string, Set<string>>();
  for (const tag of tags) {
    if (tag.startsWith("</")) {
      const inner = open.pop();
      if (inner !== undefined && closingTag(inner) === tag) continue;
      return inner === undefined
        ? `${tag} comes before <${tag.slice(2)}`
        : `${tag} closes before ${closingTag(inner)}; close the inner tag first`;
    }
    const parents = placement.get(tag) ?? new Set<string>();
    parents.add(open.at(-1) ?? "");
    placement.set(tag, parents);
    if (!tag.endsWith("/>")) open.push(tag);
  }
  const unclosed = open.at(-1);
  return unclosed === undefined ? placement : `${unclosed} is never closed`;
}

function closingTag(openTag: string): string {
  return `</${openTag.slice(1)}`;
}
