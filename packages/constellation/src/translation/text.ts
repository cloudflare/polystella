// shortcut: Core reads every line like this as one of its own segment markers and drops what follows a wrong one, so such
// lines are refused in the text and in replies. Remove both checks once Core tells its markers from the text.
const MARKER_LINE = /^@@([^@\n]+?)@@\s*$/gm;

const markersIn = (text: string): string[] => Array.from(text.matchAll(MARKER_LINE), ([, id]) => String(id).trim());

export const hasMarkerLine = (text: string): boolean => markersIn(text).length > 0;

/** Whether a reply has a marker line its prompt didn't, or has one twice: Core would silently lose the text around it. */
export function hasStrayMarker(reply: string, prompt: string): boolean {
  const sent = new Set(markersIn(prompt));
  return markersIn(reply).some((id) => !sent.delete(id));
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
