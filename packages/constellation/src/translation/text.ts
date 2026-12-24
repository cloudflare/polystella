/** A line Core may read as one of its own segment markers, which look like this one: `@@1@@`. */
const MARKER_LINE = /^[ \t>]*@@([^@\n]+)@@\s*$/gm;

/** What stands between the @@ of each such line. */
export const markersIn = (text: string): string[] => Array.from(text.matchAll(MARKER_LINE), ([, id]) => String(id).trim());

/** How often each item is in `items`. */
export function countsOf(items: Iterable<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item, (counts.get(item) ?? 0) + 1);
  return counts;
}

/**
 * Whether a reply has a marker line its prompt didn't, or has one more often: Core drops the text after a marker it
 * doesn't know.
 */
export function hasStrayMarker(reply: string, prompt: string): boolean {
  const sent = countsOf(markersIn(prompt));
  return [...countsOf(markersIn(reply))].some(([marker, count]) => count > (sent.get(marker) ?? 0));
}

const countFences = (text: string): number => text.match(/^```/gm)?.length ?? 0;

/**
 * Whether Core would cut a code fence off the text itself. It takes one around a whole reply for wrapping, so what is left
 * must have as many fences as the prompt.
 */
export function losesFence(reply: string, prompt: string): boolean {
  const text = reply.trim();
  return /^```[^\n]*\n[^]*\n```$/.test(text) && countFences(text) - 2 !== countFences(prompt);
}

/** A text as its paragraphs and the whitespace before, between and after them: one more gap than paragraphs. */
export interface Paragraphs {
  paragraphs: string[];
  gaps: string[];
}

/** Splits at blank lines. Every character of `text` is in exactly one paragraph or gap. */
export function splitParagraphs(text: string): Paragraphs {
  const body = text.trim();
  const start = text.indexOf(body);
  const paragraphs: string[] = [];
  const gaps = [text.slice(0, start)];
  let from = 0;
  for (const { 0: space, index } of body.matchAll(/\s+/g)) {
    // Two line breaks with nothing but whitespace between them.
    if (space.split(/\r\n|\r|\n/).length < 3) continue;
    paragraphs.push(body.slice(from, index));
    gaps.push(space);
    from = index + space.length;
  }
  return { paragraphs: [...paragraphs, body.slice(from)], gaps: [...gaps, text.slice(start + body.length)] };
}

export const joinParagraphs = ({ paragraphs, gaps }: Paragraphs): string => gaps.map((gap, i) => gap + (paragraphs[i] ?? "")).join("");
