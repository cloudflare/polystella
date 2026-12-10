import type { ContentBlockSummary } from "../contracts.js";

export interface BlockSection {
  /** The heading's text, or `null` for the text before the first heading and for single blocks. */
  heading: string | null;
  /** The heading's level, such as `H2`. */
  level: string | null;
  blocks: ContentBlockSummary[];
}

export interface BlockSections {
  /** `false` when each block is its own section. */
  grouped: boolean;
  sections: BlockSection[];
}

const HEADING_STYLE = /^h([1-6])$/;

/**
 * Splits a field's blocks at the highest heading level it uses. With a single heading at that level, it splits at
 * the next level down instead. Without headings, or when that leaves one section, each block is its own section.
 */
export function blockSections(blocks: readonly ContentBlockSummary[]): BlockSections {
  const levels = blocks.map(headingLevel);
  const used = [...new Set(levels.filter((level) => level !== null))].sort((a, b) => a - b);
  const [top, next] = used;
  const splitLevel = top !== undefined && next !== undefined && levels.filter((level) => level === top).length === 1 ? next : top;
  const sections: BlockSection[] = [];
  if (splitLevel !== undefined) {
    blocks.forEach((block, index) => {
      const level = levels[index] ?? null;
      const current = sections.at(-1);
      if (level !== null && level <= splitLevel) sections.push({ heading: block.preview, level: `H${level}`, blocks: [block] });
      else if (current === undefined) sections.push({ heading: null, level: null, blocks: [block] });
      else current.blocks.push(block);
    });
  }
  if (sections.length > 1) return { grouped: true, sections };
  return { grouped: false, sections: blocks.map((block) => ({ heading: null, level: null, blocks: [block] })) };
}

/** `picked` with `keys` ticked or unticked, in the field's block order. */
export function setPickedKeys(all: readonly string[], picked: readonly string[], keys: readonly string[], checked: boolean): string[] {
  return all.filter((key) => (keys.includes(key) ? checked : picked.includes(key)));
}

/** Picked sections out of all, or picked blocks once a section is only partly picked. */
export function pickCount(
  blocks: readonly ContentBlockSummary[],
  picked: readonly string[],
): { picked: number; total: number; unit: "section" | "block" } {
  const { grouped, sections } = blockSections(blocks);
  const counts = sections.map((section) => section.blocks.filter((block) => picked.includes(block.key)).length);
  const partial = counts.some((count, index) => count > 0 && count < (sections[index]?.blocks.length ?? 0));
  if (!grouped || partial)
    return { picked: blocks.filter((block) => picked.includes(block.key)).length, total: blocks.length, unit: "block" };
  return { picked: counts.filter((count) => count > 0).length, total: sections.length, unit: "section" };
}

function headingLevel(block: ContentBlockSummary): number | null {
  const match = block.style === undefined ? null : HEADING_STYLE.exec(block.style);
  return match?.[1] === undefined ? null : Number(match[1]);
}
