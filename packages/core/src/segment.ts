import type { InlineMarkup } from "./inline-markup.js";

/** Smallest independently translated unit, identified for response matching. */
export interface Segment {
  /** Unique within one translation input. */
  id: string;
  text: string;
  /** Inline markup to swap for placeholders before the model call and check afterwards. */
  markup?: InlineMarkup | undefined;
  /** Segment context: a short note on what this text means, sent beside it in the prompt and never translated or returned. */
  context?: string | undefined;
  /** Headings of the section this text belongs to, broadest first, its own heading last; sent as context, never translated. */
  headingPath?: readonly string[] | undefined;
}

export function assertUniqueSegmentIds(ids: readonly string[]): void {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) throw new Error(`[polystella] duplicate segment id "${id}"`);
    seen.add(id);
  }
}
