import type { TranslationFinding, TranslationValidator } from "@cloudflare/polystella-core";
import { markdownAdapter } from "@cloudflare/polystella-core/adapters";
import { describeTokenValidationIssue, validateTokenPreservation } from "@cloudflare/polystella-core/catalog/translate";
import type { ReadContent } from "./content.js";
import { markdownCost } from "./markdown-size.js";
import type { TranslationProblemCode } from "./outcomes.js";
import { countsOf, markersIn } from "./text.js";

/** The parts of a Markdown tree this file reads. */
interface Node {
  type: string;
  children?: Node[] | undefined;
  value?: string | undefined;
  url?: string | undefined;
  identifier?: string | undefined;
  referenceType?: string | undefined;
  position?: { start: { offset?: number | undefined }; end: { offset?: number | undefined } } | undefined;
}

/** Text and its style, which a translation may change. */
const FREE = new Set(["root", "text", "emphasis", "strong", "delete", "break"]);

/** The name of a link's or footnote's target, as Markdown compares it: a no-break space, for one, isn't a space to it. */
const labelOf = (label: string): string =>
  label
    .replace(/[\t\n\r ]+/g, " ")
    .replace(/^ | $/g, "")
    .toLowerCase()
    .toUpperCase()
    .toLowerCase();

/** Every node, in no particular order. A loop, so deep nesting can't overflow the stack. */
function* nodesIn(root: unknown): Generator<Node> {
  const pending = [root as Node];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    yield node;
    // One at a time: a very long list would overflow the stack as arguments.
    for (const child of node.children ?? []) pending.push(child);
  }
}

/** The labels that a document's links and footnotes can use. */
export function definitionsIn(root: unknown): ReadonlySet<string> {
  const labels = new Set<string>();
  for (const { type, identifier = "" } of nodesIn(root)) {
    if (type === "definition") labels.add(labelOf(identifier));
    if (type === "footnoteDefinition") labels.add(labelOf(`^${identifier}`));
  }
  return labels;
}

/**
 * `text` with each `[guide]` and `[guide][]` written as `[guide][guide]`, so the words can be translated and the link
 * still leads somewhere. The same goes for images.
 */
export function withFullReferences(text: string, root: unknown): string {
  const labels = [...nodesIn(root)].flatMap(({ type, referenceType, identifier, position }) => {
    const end = position?.end.offset;
    if ((type !== "linkReference" && type !== "imageReference") || referenceType === "full" || end === undefined) return [];
    return [{ from: referenceType === "collapsed" ? end - 2 : end, end, label: `[${identifier ?? ""}]` }];
  });
  let written = "";
  let copied = 0;
  for (const { from, end, label } of labels.sort((a, b) => a.end - b.end)) {
    written += text.slice(copied, from) + label;
    copied = end;
  }
  return written + text.slice(copied);
}

/** What a translation must keep: `inline` in any order, and `blocks` as they are. */
interface Markup {
  inline: string[];
  blocks: string;
}

/** Inside a quote, the lines after the first start with its marks, which belong to the quote. */
const QUOTE_MARKS = /(\n[ \t]*)(?:>[ \t]?)+/g;

/** Reads one text as the document would. Undefined when it isn't valid on its own. */
function markupOf(text: string, format: "markdown" | "mdx", definitions: ReadonlySet<string>): Markup | undefined {
  const used = new Set(Array.from(text.matchAll(/\[((?:\\.|[^[\]\\])+)\]/g), ([, label]) => labelOf(label ?? "")));
  const linked = [...used].filter((label) => definitions.has(label)).map((label) => `\n\n[${label}]: x`);
  const source = text + linked.join("");
  let root: Node;
  try {
    root = markdownAdapter.parse(source, `text.${format}`);
  } catch {
    return undefined;
  }
  const inline: string[] = [];
  const blocks: string[] = [];
  // A loop, so a deeply nested reply can't overflow the stack.
  const pending: Node[] = [root];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    const { type, value = "", children = [] } = node;
    const start = node.position?.start.offset ?? 0;
    const end = node.position?.end.offset ?? 0;
    // The definitions added above.
    if (start >= text.length && linked.length > 0 && type.toLowerCase().endsWith("definition")) continue;
    if (type === "link" || type === "image") inline.push(`the ${type} to ${node.url ?? ""}`);
    else if (type.endsWith("Reference")) inline.push(`the ${type.replace("Reference", "")} reference [${node.identifier ?? ""}]`);
    else if (type === "inlineCode") inline.push(`the code \`${value}\``);
    else if (type === "html") inline.push(value);
    else if (type.startsWith("mdxJsx")) inline.push(source.slice(start, children[0]?.position?.start.offset ?? end));
    else if (type.endsWith("Expression")) inline.push(`{${value}}`);
    else if (!FREE.has(type)) blocks.push(type);
    for (const child of children.toReversed()) pending.push(child);
  }
  return { inline, blocks: blocks.join() };
}

/** Each item of `expected` that `actual` lacks, once. */
const lacking = (expected: string[], actual: string[]): string[] => {
  const counts = countsOf(actual);
  return [...countsOf(expected)].filter(([item, count]) => count > (counts.get(item) ?? 0)).map(([item]) => item);
};

/** A model often translates the label of a link too. */
const LABELLED = /^the (?:link|image) reference (\[[^]*\])$/;

const compare = (source: string[], translation: string[]): string[] => {
  const added = lacking(translation, source);
  const missing = lacking(source, translation).map((item) => {
    // The words right after a bare address become part of it, as in languages that write no space there.
    const isJoined = added.some((other) => other.startsWith(item)) && /^the link to \w/.test(item);
    return `missing ${item.replace(LABELLED, "$&, written as [translated words]$1")}${isJoined ? "; put a space after a web address" : ""}`;
  });
  return [...missing, ...added.map((item) => `${item} is not in the source, or not as often`)];
};

/**
 * What to read a text behind, and the blocks that then hold it, first match wins. A list item may start with "export",
 * which is code at the start of an MDX document. A heading or a cell may start with "# ", "- " or "1. ", which is only
 * text there.
 */
const LEADS: [string, string][] = [
  ["", "paragraph"],
  ["- ", "list,listItem,paragraph"],
  ["x ", "paragraph"],
];

/** What would end a heading or a cell of a table early, or join the cell to the next, though a paragraph can have it. */
const SPLITTERS: [RegExp, string][] = [
  [/[\r\n]/, "a line break is not in the source"],
  [/(?<!\\)\|/, "a | is not in the source; write \\| instead"],
  [/(?:^|[ \t])#+[ \t]*$/, "a # at the end is not in the source; write \\# instead"],
  [/(?<!\\)(?:\\\\)*\\$/, "a \\ at the end is not in the source"],
];

/** A translation 1.7 times as long as its source costs this many times as much to read. */
const USUAL_GROWTH = 3;
/** A model can write what the parser is slow to read. This is for all replies together, beyond the usual growth, in page budgets. */
const MAX_EXTRA_COST = 2;

/**
 * Our own check of each translation, beside Core's: it has the same placeholders, lines that look like markers, links,
 * code, expressions and components, and is still one text. The messages go to the model, and `rule` to the caller.
 */
export function checkMarkup({ format, definitions }: Pick<ReadContent, "format" | "definitions">): TranslationValidator {
  const sources = new Map<string, { markup: Markup | undefined; lead: string; cost: number }>();
  let extraCost = 0;
  const markupProblems = (id: string, source: string, translation: string): string[] => {
    const markers = compare(markersIn(source), markersIn(translation)).map((problem) => `marker line: ${problem}`);
    // Front matter is plain text.
    if ((format !== "markdown" && format !== "mdx") || !id.startsWith("body:")) return markers;
    const inQuote = source.search(QUOTE_MARKS) !== -1;
    const read = (text: string, lead: string) => markupOf(lead + (inQuote ? text.replace(QUOTE_MARKS, "$1") : text), format, definitions);
    let known = sources.get(id);
    if (known === undefined) {
      known = { markup: undefined, lead: "", cost: markdownCost(source, format) };
      for (const [lead, blocks] of LEADS) {
        const markup = read(source, lead);
        if (markup?.blocks !== blocks) continue;
        known = { ...known, markup, lead };
        break;
      }
      sources.set(id, known);
    }
    const extra = Math.max(0, markdownCost(translation, format) - USUAL_GROWTH * known.cost);
    if (!(extraCost + extra <= MAX_EXTRA_COST)) return [...markers, "the translation is too long to check, or has too many marks"];
    extraCost += extra;
    const before = known.markup;
    const after = read(translation, known.lead);
    if (after === undefined || before === undefined)
      return [...markers, "the translation isn't valid MDX; write a plain < as \\< and a plain { as \\{"];
    const added = SPLITTERS.flatMap(([splitter, problem]) => (splitter.test(translation) && !splitter.test(source) ? [problem] : []));
    const isSplit = before.blocks !== after.blocks;
    return [
      ...markers,
      ...compare(before.inline, after.inline),
      ...added,
      ...(isSplit
        ? ["the text must stay one paragraph: it can't become a heading, list, quote or code block. Write a number at its start as 1\\."]
        : []),
    ];
  };
  return ({ translations }) =>
    translations.flatMap(({ segment, translation }): TranslationFinding[] => {
      // Core checks a catalog's placeholders itself, by the catalog's own syntax.
      const issue = format === "catalog" ? null : validateTokenPreservation(segment.id, segment.text, translation);
      const placeholders = issue ? describeTokenValidationIssue(issue) : [];
      const markup = markupProblems(segment.id, segment.text, translation);
      return [
        { rule: "PLACEHOLDER_MISMATCH" satisfies TranslationProblemCode, problems: placeholders },
        { rule: "MARKUP_MISMATCH" satisfies TranslationProblemCode, problems: markup },
      ].flatMap(({ rule, problems }) =>
        problems.length === 0 ? [] : [{ id: segment.id, severity: "blocking" as const, message: problems.join("; "), rule }],
      );
    });
}
