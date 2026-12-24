/**
 * Inline markup a segment carries: `html` masks tags such as `<gradient>…</gradient>`;
 * `markdown` also masks links, images, emphasis, code spans and escapes.
 */
export type InlineMarkup = "html" | "markdown";

interface MarkupToken {
  value: string;
  role: "open" | "close" | "standalone";
  /** Index of the paired token, for `open` and `close`. */
  pair?: number;
}

/** Segment text with its inline markup swapped for `{{ps_N}}` placeholders. */
export interface MaskedText {
  text: string;
  tokens: readonly MarkupToken[];
}

type RestoredText = { text: string; problems?: undefined } | { text?: undefined; problems: string[] };

const TOKEN_PATTERN = /\{\{ps_(\d+)\}\}/g;
const MAX_EMPHASIS_DEPTH = 10;
const TAG_PATTERN = /<\/?[A-Za-z][\w.:-]*(?:\s[^<>]*?)?\/?>/g;

export const INLINE_MARKUP_PROMPT_RULE =
  "Some segments contain placeholders like {{ps_1}} that stand for formatting or links. Copy every placeholder exactly once and never translate it. A pair like {{ps_1}}text{{ps_2}} wraps text: keep the translation of that text between the same two placeholders, in the same order. You may move placeholders to fit the target language's word order.";

/** Returns `null` when the text has no markup to protect. */
export function maskInlineMarkup(source: string, markup: InlineMarkup): MaskedText | null {
  // shortcut: text that already contains our placeholder syntax is sent unmasked; switch tokens if real content needs it.
  if (/\{\{ps_\d+\}\}/.test(source)) return null;
  const tokens: MarkupToken[] = [];
  const token = (value: string, role: MarkupToken["role"], pair?: number): string => {
    // A link's title or label can hold code or an escape that is a placeholder already; the model never sees that one.
    const whole = value.replace(TOKEN_PATTERN, (inner, digits: string) => tokens[Number(digits) - 1]?.value ?? inner);
    tokens.push({ value: whole, role, ...(pair === undefined ? {} : { pair }) });
    return `{{ps_${tokens.length}}}`;
  };
  const wrap = (open: string, inner: string, close: string): string => {
    const openIndex = tokens.length;
    const openToken = token(open, "open", openIndex + 1);
    const closeToken = token(close, "close", openIndex);
    return `${openToken}${inner}${closeToken}`;
  };

  let text = source;
  if (markup === "markdown") {
    text = text
      // Together, because an escaped backtick opens no code span and a backslash in one escapes nothing.
      // A run of backticks that nothing closes is taken whole, so its inside isn't tried as another start.
      .replace(/\\[\\`*_{}[\]()#+\-.!<>~|]|(`+)(?!`)[\s\S]*?[^`]\1(?!`)|`+/g, (literal) =>
        /^`/.test(literal) && !/[^`]/.test(literal) ? literal : token(literal, "standalone"),
      )
      .replace(/<(?:https?:\/\/|mailto:)[^\s<>]+>/g, (autolink) => token(autolink, "standalone"));
  }
  text = maskTags(text, token, tokens.length);
  if (markup === "markdown") {
    text = text
      .replace(/\[\^[^\]\s]+\]/g, (footnote) => token(footnote, "standalone"))
      .replace(/(!?\[)([^[\]]*)(\]\([^()\s]*(?:\s+"[^"]*")?\)|\]\[[^[\]]*\])/g, (_whole, open: string, inner: string, close: string) =>
        wrap(open, inner, close),
      );
    // Each pattern takes the rest of the text when nothing closes its marker, as nothing then closes a later one either.
    const strong = (part: string, markers: readonly string[]): string =>
      part.replace(
        new RegExp(`(${markers.join("|").replaceAll("*", "\\*")})(?=\\S)(?:([\\s\\S]*?\\S)\\1|([\\s\\S]*))`, "g"),
        (_whole, marker: string, inner: string | undefined, rest: string) => {
          if (inner !== undefined) return wrap(marker, inner, marker);
          const others = markers.filter((other) => other !== marker);
          return marker + (others.length === 0 ? rest : strong(rest, others));
        },
      );
    const single = (pattern: RegExp) => (part: string) =>
      part.replace(pattern, (whole, marker: string, inner?: string) => (inner === undefined ? whole : wrap(marker, inner, marker)));
    for (const pass of [
      (part: string) => strong(part, ["**", "__", "~~"]),
      single(/(?<![\w*])(\*)(?=[^\s*])(?:([\s\S]*?[^\s*])\*(?![\w*])|[\s\S]*)/g),
      single(/(?<![\w])(_)(?=[^\s_])(?:([\s\S]*?[^\s_])_(?!\w)|[\s\S]*)/g),
    ]) {
      // shortcut: emphasis nested deeper than this is sent as it is; pair markers with a stack if real content needs it.
      for (let depth = 0, previous = ""; depth < MAX_EMPHASIS_DEPTH && text !== previous; depth += 1) {
        previous = text;
        text = pass(text);
      }
    }
  }
  return tokens.length === 0 ? null : renumberInReadingOrder(text, tokens);
}

/** Masking runs in passes, so numbers are reassigned to read 1, 2, 3… from the start of the text. */
function renumberInReadingOrder(text: string, tokens: readonly MarkupToken[]): MaskedText {
  const order = [...text.matchAll(TOKEN_PATTERN)].map((match) => Number(match[1]) - 1);
  const newIndex = new Map(order.map((oldIndex, index) => [oldIndex, index]));
  const renumbered = order.map((oldIndex): MarkupToken => {
    const { value, role, pair } = tokens[oldIndex] ?? { value: "", role: "standalone" };
    const newPair = pair === undefined ? undefined : newIndex.get(pair);
    return { value, role, ...(newPair === undefined ? {} : { pair: newPair }) };
  });
  return {
    text: text.replace(TOKEN_PATTERN, (_whole, digits: string) => `{{ps_${(newIndex.get(Number(digits) - 1) ?? 0) + 1}}}`),
    tokens: renumbered,
  };
}

/** Puts the markup back, or lists what the translation lost, duplicated, reordered or emptied. */
export function restoreInlineMarkup(translation: string, masked: MaskedText): RestoredText {
  const problems: string[] = [];
  const seen = new Map<number, number>();
  const order: number[] = [];
  for (const match of translation.matchAll(TOKEN_PATTERN)) {
    const index = Number(match[1]) - 1;
    if (masked.tokens[index] === undefined) problems.push(`${match[0]} is not in the source`);
    else {
      seen.set(index, (seen.get(index) ?? 0) + 1);
      order.push(index);
    }
  }
  for (const [index] of masked.tokens.entries()) {
    const count = seen.get(index) ?? 0;
    if (count === 0) problems.push(`missing {{ps_${index + 1}}}`);
    if (count > 1) problems.push(`{{ps_${index + 1}}} appears ${count} times`);
  }
  if (problems.length === 0 && nestsCorrectly(sourceOrder(masked), masked.tokens)) {
    const nesting = nestingProblem(order, masked.tokens);
    problems.push(...(nesting === null ? emptiedPairs(translation, masked) : [nesting]));
  }
  if (problems.length > 0) return { problems };
  return { text: translation.replace(TOKEN_PATTERN, (_whole, digits: string) => masked.tokens[Number(digits) - 1]?.value ?? "") };
}

function maskTags(text: string, token: (value: string, role: MarkupToken["role"], pair?: number) => string, firstToken: number): string {
  const tags = text.match(TAG_PATTERN) ?? [];
  const partners = new Map<number, number>();
  const openStack: { index: number; name: string | undefined }[] = [];
  const openCount = new Map<string | undefined, number>();
  for (const [index, tag] of tags.entries()) {
    if (tag.endsWith("/>")) continue;
    const name = /^<\/?([^\s/>]+)/.exec(tag)?.[1];
    if (!tag.startsWith("</")) {
      openStack.push({ index, name });
      openCount.set(name, (openCount.get(name) ?? 0) + 1);
    } else if ((openCount.get(name) ?? 0) > 0) {
      let open = openStack.pop();
      for (; open !== undefined; open = openStack.pop()) {
        openCount.set(open.name, (openCount.get(open.name) ?? 0) - 1);
        if (open.name === name) break;
      }
      if (open !== undefined) partners.set(open.index, index).set(index, open.index);
    }
  }
  // Every tag becomes one token, in order, so a partner's number is known before it is written.
  let index = -1;
  return text.replace(TAG_PATTERN, (tag) => {
    index += 1;
    const partner = partners.get(index);
    if (partner === undefined) return token(tag, "standalone");
    return token(tag, partner > index ? "open" : "close", firstToken + partner);
  });
}

function sourceOrder(masked: MaskedText): number[] {
  return [...masked.text.matchAll(TOKEN_PATTERN)].map((match) => Number(match[1]) - 1);
}

function nestsCorrectly(order: readonly number[], tokens: readonly MarkupToken[]): boolean {
  return nestingProblem(order, tokens) === null;
}

function nestingProblem(order: readonly number[], tokens: readonly MarkupToken[]): string | null {
  const open: number[] = [];
  for (const index of order) {
    const token = tokens[index];
    if (token?.role === "open") open.push(index);
    else if (token?.role === "close") {
      if (open.at(-1) !== token.pair) return `{{ps_${index + 1}}} must close {{ps_${(token.pair ?? 0) + 1}}}, which has to come before it`;
      open.pop();
    }
  }
  return null;
}

function emptiedPairs(translation: string, masked: MaskedText): string[] {
  const source = charactersBefore(masked.text);
  const target = charactersBefore(translation);
  return masked.tokens.flatMap(({ role, pair }, index) => {
    if (role !== "open" || pair === undefined || source.get(pair) === source.get(index) || target.get(pair) !== target.get(index))
      return [];
    return [`the text between {{ps_${index + 1}}} and {{ps_${pair + 1}}} is empty`];
  });
}

/** How many characters, without spaces and placeholders, come before each placeholder. */
function charactersBefore(text: string): Map<number, number> {
  const before = new Map<number, number>();
  let count = 0;
  let from = 0;
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    count += text.slice(from, match.index).replace(/\s+/g, "").length;
    from = match.index + match[0].length;
    before.set(Number(match[1]) - 1, count);
  }
  return before;
}
