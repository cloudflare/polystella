import type { DoNotTranslateEntry, PreferredTranslation } from "@cloudflare/polystella-core";
import { type Change, applyChanges, changeScopes } from "./changes.js";
import type { DeletionImpact } from "./deletions.js";
import { digestLines, digestOf, viewDiffs } from "./digest.js";
import { SHARED, type Workspace } from "./model.js";
import type { BundleStyleRule, InflectionLine } from "./releases.js";

/** One entry of a locale glossary, as the model sees it. */
export type GlossaryLine =
  | { list: "doNotTranslate"; entry: DoNotTranslateEntry }
  | { list: "preferredTranslations"; source: string; entry: PreferredTranslation }
  | { list: "styleRules"; entry: BundleStyleRule }
  | { list: "inflectionRules"; rule: InflectionLine };

/** What one content source's glossary gains and loses in one locale. */
export interface SourceLocaleDiff {
  project: string;
  source: string;
  locale: string;
  removed: GlossaryLine[];
  added: GlossaryLine[];
}

/** Projects whose views `changes` can reach: all of them once a change sits in the shared layers. */
const reachable = (changes: Change[]): ((project: string) => boolean) => {
  const named = new Set(changes.flatMap(changeScopes).map((s) => s.project));
  return named.has(SHARED) ? () => true : (project) => named.has(project);
};

/**
 * What publishing `changes` over `published` does to every content source's effective glossary, locale by locale.
 * Only views that change are listed. A deleted source or locale loses all its lines; a new one gains them.
 */
// shortcut: reordering style rules alone shows no lines; list order changes if reviewers need to see them.
export const previewChanges = (published: Workspace, changes: Change[]): SourceLocaleDiff[] =>
  viewDiffs(published, applyChanges(published, changes), reachable(changes));

/**
 * A fingerprint of `previewChanges` and of what a removal deletes, closes and stops (`deletionImpact`), so a publish
 * or an approval can tell whether that changed since someone confirmed it. Without an impact it's the glossary
 * part alone. Sorted by code unit, not `localeCompare`, so a browser in any language computes the server's value.
 */
export const previewDigest = (published: Workspace, changes: Change[], impact: DeletionImpact | null = null): Promise<string> =>
  digestOf(digestLines(previewChanges(published, changes)), impact);
