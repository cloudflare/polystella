import type { Heading, Paragraph, Root, TableCell } from "mdast";
import type { Processor } from "unified";

const TRANSLATABLE_BLOCK_TYPES = new Set(["paragraph", "heading", "tableCell"]);
const RECURSE_INTO_TYPES = new Set([
  "root",
  "blockquote",
  "list",
  "listItem",
  "table",
  "tableRow",
  "footnoteDefinition",
  "mdxJsxFlowElement",
]);

export type TranslatableBlock = Paragraph | Heading | TableCell;

interface BlockVisit {
  block: TranslatableBlock;
  id: string;
  /** Headings of the section the block belongs to, broadest first; a heading ends its own path. Empty before the first heading. */
  headingPath: string[];
}

export function visitTranslatableBlocks(ast: Root, visitor: (visit: BlockVisit) => void): void {
  let index = 0;
  const headings: Array<{ depth: number; text: string }> = [];
  const walk = (node: unknown): void => {
    if (!isMdastLikeNode(node)) return;
    if (TRANSLATABLE_BLOCK_TYPES.has(node.type)) {
      const block = node as TranslatableBlock;
      if (block.type === "heading") {
        while ((headings.at(-1)?.depth ?? 0) >= block.depth) headings.pop();
        const text = plainText(block).replace(/\s+/g, " ").trim();
        if (text.length > 0) headings.push({ depth: block.depth, text });
      }
      visitor({ block, id: `body:${index}`, headingPath: headings.map(({ text }) => text) });
      index++;
      return;
    }
    if (RECURSE_INTO_TYPES.has(node.type) && Array.isArray(node.children)) {
      // A heading inside a quote, list or JSX block covers only the rest of that container.
      const outer = node.type === "root" ? undefined : [...headings];
      for (const child of node.children) walk(child);
      if (outer !== undefined) headings.splice(0, headings.length, ...outer);
    }
  };
  walk(ast);
}

/** The file's leading U+FEFF, if any. Parsers don't count it, so AST offsets start after it. */
export function byteOrderMark(source: string): string {
  return source.startsWith("\uFEFF") ? "\uFEFF" : "";
}

/** Where a block's text starts and ends, noted by `remarkNoteSpans`. */
const notedSpans = new WeakMap<object, { start: number; end: number }>();

/**
 * Notes every block's span before GFM turns an address such as `"www.example.com"` into nodes without a position. Goes
 * before `remarkGfm`, because the first extension's transform runs first.
 */
export function remarkNoteSpans(this: Processor): void {
  const data = this.data() as { fromMarkdownExtensions?: unknown[] };
  (data.fromMarkdownExtensions ??= []).push({ transforms: [noteInlineSpans] });
}

function noteInlineSpans(ast: Root): undefined {
  const pending: unknown[] = [ast];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (!isMdastLikeNode(node)) continue;
    const span = TRANSLATABLE_BLOCK_TYPES.has(node.type) ? inlineSpan(node as TranslatableBlock) : undefined;
    if (span !== undefined) notedSpans.set(node, span);
    for (const child of node.children ?? []) pending.push(child);
  }
}

export function inlineSpan(block: TranslatableBlock): { start: number; end: number } | undefined {
  const noted = notedSpans.get(block);
  if (noted !== undefined) return noted;
  const first = block.children[0];
  const last = block.children.at(-1);
  const start = first?.position?.start?.offset;
  const end = last?.position?.end?.offset;
  return typeof start === "number" && typeof end === "number" ? { start, end } : undefined;
}

/** Visible text only: link URLs, raw HTML and MDX expressions stay out of the prompt's heading path. */
function plainText(node: unknown): string {
  if (!isMdastLikeNode(node)) return "";
  if ((node.type === "text" || node.type === "inlineCode") && "value" in node && typeof node.value === "string") return node.value;
  if (node.type === "break") return " ";
  if (node.type === "image" || node.type === "imageReference") return "alt" in node && typeof node.alt === "string" ? node.alt : "";
  return Array.isArray(node.children) ? node.children.map(plainText).join("") : "";
}

function isMdastLikeNode(node: unknown): node is { type: string; children?: unknown[] } {
  return typeof node === "object" && node !== null && typeof (node as { type?: unknown }).type === "string";
}
