import type { GlossaryEntryFlags } from "@cloudflare/polystella-core";
import { type Term, translationsOf } from "../../src/index.js";

/**
 * The term to save when an editor sets `translations` and `flags`: `existing` updated, or a new one built on `fresh`.
 * A warning is about the translation it was raised for, so it survives flag edits and goes when the translation changes.
 */
export function editedTerm(
  existing: Term | undefined,
  fresh: Pick<Term, "id" | "scope" | "source">,
  [translation, ...others]: [string, ...string[]],
  { ignoreCase, inflections, warnOnly }: GlossaryEntryFlags,
): Term {
  const fields = { translation, otherTranslations: others.length > 0 ? others : undefined, ignoreCase, inflections, warnOnly };
  if (!existing) return { ...fresh, ...fields };
  const { warning, ...rest } = existing;
  const before = translationsOf(existing);
  const unchanged = before.length === others.length + 1 && before.every((t, i) => t === (i === 0 ? translation : others[i - 1]));
  return { ...rest, ...fields, ...(unchanged && warning !== undefined ? { warning } : {}) };
}
