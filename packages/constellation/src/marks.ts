/**
 * Says whether the drafts someone has of a layer are still current: any change to them gives another mark. Published entries
 * need none, because they only change in a publish, which has a number.
 */
export interface LayerMark {
  /** How many drafts the layer has, so adding up the layers counts every draft once. */
  drafts: number;
  mark: string;
  /**
   * The mark of the drafts in other layers whose published entry is in this one, when there are any: an approval can leave such a
   * draft behind. A save's answer leaves it out.
   */
  moved?: string | undefined;
  /**
   * How many of the layer's published entries have a review flag, when any do. Flags are only raised in a publish, so under one publish
   * number fewer flags is the only thing that can happen, and the count notices it. Apart from `mark`, which counts drafts alone.
   * A save's answer leaves it out.
   */
  flags?: number | undefined;
}

/** The state someone has parts of: the last publish, and a mark per layer. A layer that isn't listed has no drafts. */
export interface Marks {
  publish: number;
  layers: Record<string, LayerMark>;
}

/** The first 32 bits of a draft's version, which is 16 random hex digits. Drafts from before versions have "", which counts as 0. */
const versionNumber = (version: string): number => (version === "" ? 0 : Number.parseInt(version.slice(0, 8), 16));

/** A mark from the number of drafts and the sum of their `versionNumber`s, which SQL can add up too. */
export const markFrom = (drafts: number, sum: number): string => `${drafts}:${sum.toString(16)}`;

/** The mark of drafts with these versions, in any order. */
export const markOf = (versions: string[]): string =>
  markFrom(
    versions.length,
    versions.reduce((sum, version) => sum + versionNumber(version), 0),
  );

export const NO_DRAFTS: LayerMark = { drafts: 0, mark: markOf([]) };
