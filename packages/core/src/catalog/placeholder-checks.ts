import { isLiteralElement, isPluralElement, isSelectElement, TYPE, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";

import { argumentKinds, placeholderText, walk, type MessageSyntax } from "./message.js";

/** Fewest and most times a placeholder is written in one rendering of a message, across plural/select branches. */
type Occurrences = readonly [min: number, max: number];

/** `%{name}` in plain text: filled in by the app after formatting, so it is text to the message parser. */
export const PERCENT_PLACEHOLDER_RE = /%\{\w+\}/g;

// `%{name}` and numbered component tags (`<0>`, `</0>`, `<1/>`). Prose such as `100%`, `{braces}` or `a < b` never matches.
const TEXT_PLACEHOLDER_RE = /%\{\w+\}|<\/\d+>|<\d+\s*\/?>/g;

/**
 * Placeholders the translation writes a different number of times than the source, `%{name}` and
 * numbered tags it lost or added, and tags it pairs or nests differently. Reordering is allowed. Names
 * missing on either side and plural/select placeholders are left to the caller's name and branch checks.
 */
export function placeholderCountProblems(
  source: readonly MessageFormatElement[],
  translation: readonly MessageFormatElement[],
  syntax: MessageSyntax,
): string[] {
  const named = new Set(
    [...argumentKinds(source).keys(), ...argumentKinds(translation).keys()].map((name) => placeholderText(name, syntax)),
  );
  const branching = new Set<string>();
  for (const ast of [source, translation]) {
    walk(ast, (node) => {
      if (isPluralElement(node) || isSelectElement(node)) branching.add(placeholderText(node.value, syntax));
    });
  }
  const expected = occurrences(source, syntax);
  const actual = occurrences(translation, syntax);
  const problems: string[] = [];
  let tagCountsDiffer = false;
  for (const key of new Set([...expected.keys(), ...actual.keys()])) {
    if (branching.has(key)) continue;
    const from = expected.get(key) ?? [0, 0];
    const to = actual.get(key) ?? [0, 0];
    if (from[0] === to[0] && from[1] === to[1]) continue;
    if (key.startsWith("<")) tagCountsDiffer = true;
    if (from[1] > 0 && to[1] > 0) problems.push(`${key} appears ${times(from)} in the source but ${times(to)} in the translation`);
    else if (!named.has(key)) problems.push(to[1] === 0 ? `missing ${key}` : `${key} is not in the source`);
  }
  if (!tagCountsDiffer) problems.push(...tagNestingProblems(source, translation));
  return problems;
}

function occurrences(nodes: readonly MessageFormatElement[], syntax: MessageSyntax): Map<string, Occurrences> {
  const counts = new Map<string, Occurrences>();
  const add = (key: string, [min, max]: Occurrences): void => {
    const [totalMin, totalMax] = counts.get(key) ?? [0, 0];
    counts.set(key, [totalMin + min, totalMax + max]);
  };
  for (const node of nodes) {
    if (isLiteralElement(node)) {
      for (const token of textPlaceholders(node.value)) add(token, [1, 1]);
    } else if (isPluralElement(node) || isSelectElement(node)) {
      const branches = Object.values(node.options).map((option) => occurrences(option.value, syntax));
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

function tagNestingProblems(source: readonly MessageFormatElement[], translation: readonly MessageFormatElement[]): string[] {
  const expected = tagPlacement(source);
  // Tags that don't pair up in the source are checked by count only.
  if (typeof expected === "string") return [];
  const actual = tagPlacement(translation);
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

/** The open tags around each numbered tag (`""` for none), or the first pairing problem. */
function tagPlacement(ast: readonly MessageFormatElement[]): Map<string, Set<string>> | string {
  const open: string[] = [];
  const placement = new Map<string, Set<string>>();
  let problem: string | undefined;
  walk(ast, (node) => {
    if (problem !== undefined || !isLiteralElement(node)) return;
    for (const tag of textPlaceholders(node.value)) {
      if (!tag.startsWith("<")) continue;
      if (tag.startsWith("</")) {
        const inner = open.pop();
        if (inner !== undefined && closingTag(inner) === tag) continue;
        problem =
          inner === undefined
            ? `${tag} comes before <${tag.slice(2)}`
            : `${tag} closes before ${closingTag(inner)}; close the inner tag first`;
        return;
      }
      const parents = placement.get(tag) ?? new Set<string>();
      parents.add(open.at(-1) ?? "");
      placement.set(tag, parents);
      if (!tag.endsWith("/>")) open.push(tag);
    }
  });
  const unclosed = open.at(-1);
  return problem ?? (unclosed === undefined ? placement : `${unclosed} is never closed`);
}

function closingTag(openTag: string): string {
  return `</${openTag.slice(1)}`;
}
