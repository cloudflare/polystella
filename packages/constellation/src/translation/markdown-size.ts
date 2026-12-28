import { TranslationRequestError } from "./request.js";

/** Characters outside code blocks. It bounds what is slow in a way that nothing below counts. */
const MAX_LENGTH = 100_000;
const MAX_MARKERS_ON_A_LINE = 32;
/**
 * The most that reading one request's Markdown may cost, over all its locales. The unit is one character that the parser goes
 * back over, at most 14 ns, so this is about two seconds. Each text is also read alone, so a page that is a single text takes longer.
 */
const MAX_COST = 150_000_000;
// What else costs time, in the same unit. All of them were measured.
/** For a `]` the parser goes back once more, to look for its `[`. */
const CLOSING_BRACKET = 15;
/** After a `[` it also goes back wherever an email or web address could start: at each word, and twice at an "h" or "w". */
const WORD_AFTER_BRACKET = 0.4;
/** For each word and sign of JavaScript, each time MDX reads it. */
const CODE = 20;
/** For each pair of list items, because the parser goes over all of them again for each one. */
const PAIR_OF_MARKERS = 0.4;
/** For each character of the whole page and each footnote inside another block: they all stay open until its end. */
const INNER_FOOTNOTE = 10;
const LINE = 200;
const FILLED_LINE = 2_000;

/** The markers of lists, quotes and footnotes with nothing before them on their line. */
const MARKERS = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])(?!\S)|\[\^[^\]\s]+\]:))+/;
const ONE_MARKER = />|[-+*](?!\S)|\d[.)](?!\S)|\[\^/g;
/** What the parser stops at in a paragraph. A "w" could be the start of "www.". */
const MARK = /[^\p{L}\p{M}\p{N}\s]|w/giu;
const WORD = /(?<![a-z\d])[a-z\d]/gi;
const WORD_LIKE_AN_ADDRESS = /(?<![a-z\d])[hw]/gi;

// Lines that the parser never adds to the paragraph above them.
const BLANK = /^[ \t]*$/;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const LIST_ITEM = /^ {0,3}[-+*][ \t]+\S/;
const LINK_DEFINITION = /^\[[^[\]\\^\s][^[\]\\]{0,900}\]: [\w:/.#?=&%~+@-]+(?:[ \t]+"[^"\\]*")?$/;
const DELIMITER_ROW = /^\|(?:[ \t]*:?-+:?[ \t]*\|)+$/;

const FRONT_MATTER_END = /^---[ \t]*$/;

/** The start of a code block, after its indentation. */
const FENCE_START = /^(?:`{3,}[^`]*|~{3,}.*)$/;
/** What may start or end one. Only in Markdown do four spaces make a line something else. */
const FENCE = { markdown: /^ {0,3}(`{3,}|~{3,})/, mdx: /^[ \t]*(`{3,}|~{3,})/ };

// HTML, which Markdown doesn't look into: a comment on one line, and a block that ends at the next blank line.
const isCommentLine = (line: string): boolean => line.startsWith("<!--") && line.includes("-->", 4);
const HTML_BLOCK =
  /^<\/?(?:article|aside|blockquote|center|dd|details|div|dl|dt|figure|footer|form|h[1-6]|header|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[\s/>]|$)/i;
/** What can end code or front matter that an HTML block turns out to be in. */
const ENDS_OUTER_BLOCK = /^ {0,3}(?:```|~~~|---)/;
/** HTML that goes on over blank lines, by how it starts and ends. */
const LONG_HTML = [
  ["<!--", "-->"],
  [/<\?/, /\?>/],
  [/<!\[CDATA\[/, /\]\]>/],
  [/<![a-z]/i, />/],
  [/<(?:pre|script|style|textarea)/i, /<\/(?:pre|script|style|textarea)>/i],
] as const;

// Code in MDX that surely ends on its line. Where it breaks off, as in {a +} or {new}, the parser takes it to go on, and reads it
// again at every later `}`, so only what is certain to be complete is in these.
const STRING = /"[^"\\{}]*"|'[^'\\{}]*'/.source;
const FLAT_VALUE = `(?:${STRING}|true|false|null|0|[1-9]\\d*)`;
const FLAT_LIST = `\\[[ \\t]*(?:${FLAT_VALUE}(?:,[ \\t]*${FLAT_VALUE})*)?[ \\t]*\\]`;
const FLAT_ITEM = `[a-zA-Z]\\w*:[ \\t]*${FLAT_VALUE}`;
const FLAT_OBJECT = `\\{[ \\t]*(?:${FLAT_ITEM}(?:,[ \\t]*${FLAT_ITEM})*)?[ \\t]*\\}`;
const MODULE_LINE = new RegExp(
  `^(?:import (?:\\w+|(?:\\w+, )?(?:\\{[\\w, ]*\\}|\\* as \\w+)) from (?:${STRING})|export const \\w+ = (?:${FLAT_VALUE}|${FLAT_LIST}|${FLAT_OBJECT}));?[ \\t]*$`,
);
const KEYWORD =
  "await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|function|if|implements|import|in|instanceof|interface|let|new|package|private|protected|public|return|static|super|switch|throw|try|typeof|var|void|while|with|yield";
const CLOSED_CODE = new RegExp(`\\{\\s*(?:(?!(?:${KEYWORD})\\b)[a-zA-Z]\\w*(?:\\.[a-zA-Z]\\w*)*|${STRING}|/\\*[^*{}]*\\*/)?\\s*\\}`, "g");
const CLOSED_TAG = /<(?:[^<>"'`{}]|"[^"{}]*"|'[^'{}]*')*>/g;
const MAX_CLOSED_LINE = 2_000;

/** Whether code or a tag may go on after this line of MDX. Only a JavaScript parser could tell for sure. */
const leavesCodeOpen = (line: string): boolean =>
  /[{<]/.test(line) && (line.length > MAX_CLOSED_LINE || /[{<]/.test(line.replace(CLOSED_CODE, " ").replace(CLOSED_TAG, " ")));

const count = (text: string, mark: RegExp): number => text.match(mark)?.length ?? 0;

/** The cells of a table row that starts and ends with a pipe, or 0. */
function cellsOf(line: string): number {
  const pipes = [...line.matchAll(/\\[\\|]|\|/g)].filter(([pipe]) => pipe === "|");
  return pipes[0]?.index === 0 && pipes.at(-1)?.index === line.length - 1 ? pipes.length - 1 : 0;
}

/** Refuses Markdown and MDX that would keep the parser busy for more than a moment. */
export function checkMarkdown(text: string, format: "markdown" | "mdx", locales: number): void {
  // It is read once before the first call, and each locale's result once more.
  const share = markdownCost(text, format) * (locales + 1);
  if (share === Infinity)
    throw new TranslationRequestError(
      "REQUEST_TOO_LARGE",
      `The request has more than ${MAX_LENGTH} characters of Markdown outside code blocks, or more than ${MAX_MARKERS_ON_A_LINE} ` +
        "list, quote and footnote markers at the start of one line. Split the content",
    );
  if (share > 1)
    throw new TranslationRequestError(
      "REQUEST_TOO_LARGE",
      `The request's Markdown takes ${Math.ceil(share * 100)}% of the most the app may spend on reading it, for ${locales} target locales. ` +
        "Long paragraphs, long lists and code in MDX take the most. Split them, or send fewer target locales",
    );
}

/**
 * How long the parser is busy with `text`, as a share of the most for one request, in time that grows only with the length.
 * `Infinity` for what is refused whatever the parser would take.
 * Lines count as one paragraph unless the parser is sure to read them apart or as code: a caller must not be able to hide one.
 */
export function markdownCost(text: string, format: "markdown" | "mdx"): number {
  const isMarkdown = format === "markdown";
  const lines = text.split(/\r\n|\n|\r/);
  // Markdown isn't read in front matter. Below one that never ends, the parser takes a list item for more of the paragraph above it.
  const frontMatterEnd = lines[0] === "---" ? lines.findIndex((line, i) => i > 0 && FRONT_MATTER_END.test(line)) : -1;
  const endsFrontMatter = !text.startsWith("---") || frontMatterEnd > 0;
  // The last line has no line break.
  let [cost, length, markers, innerFootnotes] = [lines.length * LINE, -1, 0, 0];
  const longHtml = new Set<string | RegExp>();
  // MDX reads code again from its start at every `}`, and an export at every blank line, until it is complete. Code in a
  // sentence ends with its paragraph. Code that starts a line can go on below, and is then taken to be open for good.
  const code = { isOpen: false, isExport: false, size: 0, read: 0 };
  let paragraph = { length: 0, marks: 0, words: 0, hasBracket: false, hasCode: false };
  const endParagraph = (): void => {
    const { marks, words, hasBracket } = paragraph;
    cost += paragraph.length * (marks + (hasBracket ? words * WORD_AFTER_BRACKET : 0));
    paragraph = { length: 0, marks: 0, words: 0, hasBracket: false, hasCode: false };
    if (!code.isOpen) code.size = 0;
  };
  /** The marks that started the code block this line is in. */
  let fence: string | undefined;
  /** What is before them. An indented block may be in a list, where it also ends with the first line that is indented less. */
  let indent = "";
  let fenceIsSure = endsFrontMatter;
  /** One that isn't followed here, such as a block beside a list's marker. An indented line of marks may be its end. */
  let hasOtherFence = false;
  let mayBeHtml = false;
  let block: "start" | "module" | "definitions" | "table" | "html" | "text" = "start";
  for (const [i, line] of lines.entries()) {
    if (i <= frontMatterEnd) continue;
    const [marked = "", marks] = FENCE[fence !== undefined && indent ? "mdx" : format].exec(line) ?? [];
    if (fence !== undefined) {
      const isEnd = marks?.startsWith(fence) && BLANK.test(line.slice(marked.length));
      fenceIsSure = !indent || BLANK.test(line) || (line.startsWith(indent) && (!isEnd || marked === indent + marks));
      if (isEnd || !fenceIsSure) fence = undefined;
      if (fenceIsSure) continue;
    }
    length += line.length + 1;
    if (length > MAX_LENGTH) return Infinity;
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
      indent = marked.slice(0, -marks.length);
      fenceIsSure &&=
        isSure && !code.isOpen && !isBelowModule && !mayBeHtml && !(indent && hasOtherFence) && FENCE_START.test(line.trimStart());
      if (fenceIsSure) {
        endParagraph();
        block = "start";
        fence = marks;
        continue;
      }
    }
    hasOtherFence ||= /```|~~~/.test(line);
    cost += FILLED_LINE;
    const [before = ""] = MARKERS.exec(line) ?? [];
    const onLine = count(before, ONE_MARKER);
    if (onLine > MAX_MARKERS_ON_A_LINE) return Infinity;
    markers += onLine;
    // One at the very start of its line is in nothing else.
    innerFootnotes += before.slice(1).split("[^").length - 1;

    const content = line.slice(before.length).trimStart();
    mayBeHtml ||= content.startsWith("<");
    if (isMarkdown) {
      for (const [start, end] of LONG_HTML) {
        const afterStart = line.split(start).slice(1).at(-1);
        if ((afterStart ?? line).split(end).length > 1) longHtml.delete(start);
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
    else if (block === "start" && isMarkdown && isCommentLine(line)) continue;
    else if (block === "start" && isMarkdown && HTML_BLOCK.test(line)) block = "html";
    else if (block === "html" && !ENDS_OUTER_BLOCK.test(line)) continue;
    else if ((block === "start" || block === "module") && !isMarkdown && MODULE_LINE.test(line)) block = "module";
    else if ((block === "start" || block === "definitions") && LINK_DEFINITION.test(line)) block = "definitions";
    else if (block === "start" && DELIMITER_ROW.test(next) && cellsOf(line) === cellsOf(next)) block = "table";
    else if (block !== "table" || !line.startsWith("|")) block = "text";
    if (block === "html") continue;
    paragraph.length += line.length + 1;
    // The line counts as a mark too: below a quote or list, the parser goes back for each line without a marker.
    paragraph.marks += 1 + count(line, MARK) + (line.split("]").length - 1) * CLOSING_BRACKET;
    paragraph.words += count(line, WORD) + count(line, WORD_LIKE_AN_ADDRESS);
    paragraph.hasBracket ||= line.includes("[");
  }
  endParagraph();
  return (cost + code.read * CODE + markers ** 2 * PAIR_OF_MARKERS + innerFootnotes * text.length * INNER_FOOTNOTE) / MAX_COST;
}
