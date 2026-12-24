import { checkSize } from "./limits.js";

const MAX_LINES = 6_000;
const MAX_MARKERS = 6_000;
const MAX_MARKERS_ON_A_LINE = 32;
/** The parser goes back over a whole paragraph for almost any mark in it, so its time grows with the square of this. */
const MAX_PARAGRAPH = 12_000;
/** For a `]` the parser goes back once more, to look for its `[`. Measured: it takes as long as this many characters. */
const CLOSING_BRACKET_WEIGHT = 15;
/** The most words and signs of code that MDX may read, counted each time it reads them. Measured: about a second. */
const MAX_CODE = 4_000_000;

/** The markers of lists, quotes and footnotes with nothing before them on their line. */
const MARKERS = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?!\S)|\[\^[^\]\s]+\]:))+/;
const ONE_MARKER = />|[-+*](?!\S)|\d[.)](?!\S)|\[\^/g;

// Lines that the parser never adds to the paragraph above them.
const BLANK = /^[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const LIST_ITEM = /^ {0,3}[-+*][ \t]+\S/;
const LINK_DEFINITION = /^\[[^[\]\\^\s][^[\]\\]{0,900}\]: [\w:/.#?=&%~+@-]+(?:[ \t]+"[^"\\]*")?$/;
const DELIMITER_ROW = /^\|(?:[ \t]*:?-+:?[ \t]*\|)+$/;

const FRONT_MATTER_END = /^---[ \t]*$/;

/** The start of a code block that is in no list or quote. */
const FENCE_START = /^(?:`{3,}[^`]*|~{3,}.*)$/;
/** What may start or end one. Only in Markdown do four spaces make a line something else. */
const FENCE = { markdown: /^ {0,3}(`{3,}|~{3,})/, mdx: /^[ \t]*(`{3,}|~{3,})/ };

// HTML, which Markdown doesn't look into: a comment on one line, and a block that ends at the next blank line.
const COMMENT_LINE = /^<!--.*-->/;
const HTML_BLOCK =
  /^<\/?(?:article|aside|blockquote|center|dd|details|div|dl|dt|figure|footer|form|h[1-6]|header|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[\s/>]|$)/i;
/** What can end code or front matter that an HTML block turns out to be in. */
const ENDS_OUTER_BLOCK = /^ {0,3}(?:```|~~~|---)/;
/** HTML that goes on over blank lines, by how it starts and ends. */
const LONG_HTML = [
  [/<!--/, /-->/],
  [/<\?/, /\?>/],
  [/<!\[CDATA\[/, /\]\]>/],
  [/<![a-z]/i, />/],
  [/<(?:pre|script|style|textarea)/i, /<\/(?:pre|script|style|textarea)>/i],
] as const;

/** An import, or an export of a flat value, that surely ends on its line. */
const MODULE_LINE =
  /^(?:import [\w$*{}, ]+ from (?:"[^"\\]*"|'[^'\\]*')|export const \w+ = (?:\w+|(?:\{(?:[\w \t:,]|"[^"\\]*"|'[^'\\]*')*\}|\[(?:[\w \t,]|"[^"\\]*"|'[^'\\]*')*\]|"[^"\\]*"|'[^'\\]*')));?[ \t]*$/;
/** Code and tags in MDX so simple that they surely end where they seem to. */
const CLOSED_CODE = /\{(?:[^{}"'`/\\<]*|\s*"[^"\\{}]*"\s*|\s*'[^'\\{}]*'\s*|\/\*[^*{}]*\*\/)\}/g;
const CLOSED_TAG = /<(?:[^<>"'`{}]|"[^"{}]*"|'[^'{}]*')*>/g;
const MAX_CLOSED_LINE = 2_000;

/** Whether code or a tag may go on after this line of MDX. Only a JavaScript parser could tell for sure. */
const leavesCodeOpen = (line: string): boolean =>
  /[{<]/.test(line) && (line.length > MAX_CLOSED_LINE || /[{<]/.test(line.replace(CLOSED_CODE, "").replace(CLOSED_TAG, "")));

/** The cells of a table row that starts and ends with a pipe, or 0. */
function cellsOf(line: string): number {
  const pipes = [...line.matchAll(/\\[\\|]|\|/g)].filter(([pipe]) => pipe === "|");
  return pipes[0]?.index === 0 && pipes.at(-1)?.index === line.length - 1 ? pipes.length - 1 : 0;
}

/**
 * Refuses Markdown and MDX that would keep the parser busy for more than a moment, in time that grows only with the length.
 * Lines count as one paragraph unless the parser is sure to read them apart or as code: a caller must not be able to hide one.
 */
export function checkMarkdown(text: string, format: "markdown" | "mdx"): void {
  const isMarkdown = format === "markdown";
  const lines = text.split(/\r\n|\n|\r/);
  // Markdown isn't read in front matter. Below one that never ends, the parser takes a list item for more of the paragraph above it.
  const frontMatterEnd = lines[0] === "---" ? lines.findIndex((line, i) => i > 0 && FRONT_MATTER_END.test(line)) : -1;
  const endsFrontMatter = !text.startsWith("---") || frontMatterEnd > 0;
  let [filled, markers, squares] = [0, 0, 0];
  const longHtml = new Set<RegExp>();
  // MDX reads code again from its start at every `}`, and an export at every blank line, until it is complete. Code in a
  // sentence ends with its paragraph. Code that starts a line can go on below, and is then taken to be open for good.
  const code = { isOpen: false, isExport: false, size: 0, read: 0 };
  let paragraph = { length: 0, brackets: 0, hasCode: false };
  const endParagraph = (): void => {
    squares += paragraph.length * (paragraph.length + CLOSING_BRACKET_WEIGHT * paragraph.brackets);
    paragraph = { length: 0, brackets: 0, hasCode: false };
    if (!code.isOpen) code.size = 0;
  };
  /** The marks that started the code block this line is in. */
  let fence: string | undefined;
  let fenceIsSure = endsFrontMatter;
  let mayBeHtml = false;
  let block: "start" | "module" | "definitions" | "table" | "html" | "text" = "start";
  for (const [i, line] of lines.entries()) {
    if (i <= frontMatterEnd) continue;
    const [marked, marks] = FENCE[format].exec(line) ?? [];
    if (fence !== undefined) {
      if (marks?.startsWith(fence) && BLANK.test(line.slice(marked?.length))) fence = undefined;
      continue;
    }
    // Also on the line where the last long block ends.
    const isSure = longHtml.size === 0;
    if (block !== "text" || (isSure && (HEADING.test(line) || (endsFrontMatter && !code.isOpen && LIST_ITEM.test(line))))) endParagraph();
    // Spaces and long words are quick to read, but not for free.
    if (code.isOpen) code.size += 1 + line.length / 16;
    if (BLANK.test(line)) {
      if (code.isExport) code.read += code.size;
      block = "start";
      mayBeHtml = false;
      continue;
    }
    // Even a complete export can go on: a line that starts with a sign or a fence is more of its code.
    const isBelowModule = !isMarkdown && MODULE_LINE.test(lines[i - 1] ?? "");
    if (marks !== undefined) {
      fenceIsSure &&= isSure && !code.isOpen && !isBelowModule && !mayBeHtml && FENCE_START.test(line);
      if (fenceIsSure) {
        endParagraph();
        block = "start";
        fence = marks;
        continue;
      }
    }
    filled += 1;
    const [before = ""] = MARKERS.exec(line) ?? [];
    const onLine = before.match(ONE_MARKER)?.length ?? 0;
    checkSize(onLine, MAX_MARKERS_ON_A_LINE, "list, quote and footnote markers at the start of one line");
    markers += onLine;

    const content = line.slice(before.length).trimStart();
    mayBeHtml ||= content.startsWith("<");
    if (isMarkdown) {
      for (const [start, end] of LONG_HTML) {
        const afterStart = line.split(start).slice(1).at(-1);
        if (end.test(afterStart ?? line)) longHtml.delete(start);
        else if (afterStart !== undefined) longHtml.add(start);
      }
    } else {
      code.isExport ||= !MODULE_LINE.test(line) && (isBelowModule || /^(?:import|export)\b/.test(line));
      paragraph.hasCode ||= leavesCodeOpen(line);
      code.isOpen ||= code.isExport || (paragraph.hasCode && /^[{<]/.test(content));
      if (code.isOpen || paragraph.hasCode) {
        for (const [mark] of line.matchAll(/\w+|[^\w\s]/g)) {
          code.size += 1;
          if (mark === "}") code.read += code.size;
        }
      }
    }

    const next = lines[i + 1] ?? "";
    if (!isSure || longHtml.size > 0) block = "text";
    else if (HEADING.test(line)) block = "start";
    else if (block === "start" && isMarkdown && COMMENT_LINE.test(line)) continue;
    else if (block === "start" && isMarkdown && HTML_BLOCK.test(line)) block = "html";
    else if (block === "html" && !ENDS_OUTER_BLOCK.test(line)) continue;
    else if ((block === "start" || block === "module") && !isMarkdown && MODULE_LINE.test(line)) block = "module";
    else if ((block === "start" || block === "definitions") && LINK_DEFINITION.test(line)) block = "definitions";
    else if (block === "start" && DELIMITER_ROW.test(next) && cellsOf(line) === cellsOf(next)) block = "table";
    else if (block !== "table" || !line.startsWith("|")) block = "text";
    if (block === "html") continue;
    paragraph.length += line.length + 1;
    paragraph.brackets += line.split("]").length - 1;
  }
  endParagraph();
  checkSize(filled, MAX_LINES, "lines of Markdown that aren't blank");
  checkSize(markers, MAX_MARKERS, "list, quote and footnote markers");
  checkSize(code.read, MAX_CODE, "words and signs of code in MDX, which count again for each } and each blank line below them");
  checkSize(
    Math.sqrt(squares + (code.read / MAX_CODE) * MAX_PARAGRAPH ** 2),
    MAX_PARAGRAPH,
    "characters in one paragraph. Several long ones, closing square brackets and code in MDX count for more",
  );
}
