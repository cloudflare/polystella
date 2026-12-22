import type { GlossaryEntryFlags } from "@cloudflare/polystella-core";
import { type Scope, type Term, findOwnTerm, ignoresCase, sameScope, termsOverlap, translationsOf } from "../../src/index.js";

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

/**
 * Another entry of `layer` that saving `editing` with this `ignoreCase` would newly collide with: two preferred translations
 * that can match the same text are one entry in a layer. An override (`own` false) collides with any entry already there.
 */
export function clashingTerm(terms: Term[], layer: Scope, editing: Term, own: boolean, ignoreCase: boolean): Term | undefined {
  if (!own) return findOwnTerm(terms, layer, editing.source, ignoreCase);
  const found = terms.find(
    (t) => t.id !== editing.id && sameScope(t.scope, layer) && termsOverlap(t.source, ignoresCase(t), editing.source, ignoreCase),
  );
  // One that already overlapped before this edit isn't something the edit introduces, so it doesn't block saving.
  return found && !termsOverlap(found.source, ignoresCase(found), editing.source, ignoresCase(editing)) ? found : undefined;
}
