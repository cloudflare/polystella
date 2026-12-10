import { Button, Checkbox, Popover } from "@cloudflare/kumo";
import { fetchBlockTypes } from "@emdash-cms/admin";
import { CaretDownIcon, CaretRightIcon, CubeIcon, ImageIcon, TextAlignLeftIcon, TextHIcon, type Icon } from "@phosphor-icons/react";
import { useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";

import type { ContentBlockSummary } from "../../../contracts.js";
import { blockSections, setPickedKeys, type BlockSection } from "../../block-sections.js";
import { plural } from "../../utils.js";
import { caretChipStyle, mutedStyle, rowStyle, SWITCH_ON_CLASS } from "../../styles.js";

interface BlockTypeDisplay {
  label: string;
  icon: Icon;
}

/** The caret half of a selected block field's chip, opening its sections and blocks. Unticking the last one turns the field off. */
export function BlockPicker({
  fieldLabel,
  blocks,
  picked,
  disabled,
  onChange,
}: {
  fieldLabel: string;
  blocks: readonly ContentBlockSummary[];
  picked: readonly string[];
  disabled: boolean;
  onChange(keys: string[]): void;
}): ReactNode {
  const titleId = useId();
  const all = blocks.map(({ key }) => key);
  const blockTypes = useBlockTypes();
  const { grouped, sections } = blockSections(blocks);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const setPicked = (keys: readonly string[], checked: boolean) => onChange(setPickedKeys(all, picked, keys, checked));
  const blockRow = (block: ContentBlockSummary, indent: boolean) => {
    const { label, icon: BlockIcon } = blockDisplay(block, blockTypes);
    return (
      <div key={block.key} style={indent ? { paddingInlineStart: 24 } : undefined}>
        <Checkbox
          checked={picked.includes(block.key)}
          disabled={disabled}
          onCheckedChange={(checked) => setPicked([block.key], checked)}
          label={
            <span style={labelStyle}>
              <BlockIcon size={16} aria-hidden="true" style={{ flex: "none" }} />
              <span style={nameStyle}>{label}</span>
              {block.preview === "" && block.type !== "block" ? <span style={metaStyle}>(no text)</span> : null}
              {block.isNew ? <span style={metaStyle}>· new</span> : null}
            </span>
          }
        />
      </div>
    );
  };
  const sectionRows = (section: BlockSection) => {
    const keys = section.blocks.map(({ key }) => key);
    const sectionKey = keys[0] ?? "";
    const blocksId = `${titleId}-${sectionKey}`;
    const count = keys.filter((key) => picked.includes(key)).length;
    const name = section.heading === null ? "Intro" : section.heading || "Untitled heading";
    const isOpen = open.has(sectionKey);
    return (
      <div key={sectionKey} style={{ display: "grid", gap: 6 }}>
        <div style={{ ...rowStyle, flexWrap: "nowrap", gap: 4, justifyContent: "space-between" }}>
          <Checkbox
            checked={count === keys.length}
            indeterminate={count > 0 && count < keys.length}
            disabled={disabled}
            onCheckedChange={() => setPicked(keys, count < keys.length)}
            label={
              <span style={labelStyle}>
                {section.level === null ? null : <span style={levelStyle}>{section.level}</span>}
                <span style={nameStyle}>{name}</span>
                <span style={metaStyle}>{plural(keys.length, "block")}</span>
                {section.blocks.some((block) => block.isNew) ? <span style={metaStyle}>· new</span> : null}
              </span>
            }
          />
          {keys.length > 1 ? (
            <Button
              variant="ghost"
              shape="square"
              size="sm"
              icon={isOpen ? CaretDownIcon : <CaretRightIcon className="rtl:-scale-x-100" />}
              aria-label={`${isOpen ? "Hide" : "Show"} blocks in ${name}`}
              aria-expanded={isOpen}
              aria-controls={isOpen ? blocksId : undefined}
              onClick={() => setOpen((current) => toggled(current, sectionKey))}
            />
          ) : null}
        </div>
        {isOpen ? (
          <div id={blocksId} role="group" aria-label={name} style={{ display: "grid", gap: 6 }}>
            {section.blocks.map((block) => blockRow(block, true))}
          </div>
        ) : null}
      </div>
    );
  };
  return (
    <Popover.Root>
      <Popover.Trigger
        disabled={disabled}
        aria-label={`${fieldLabel} blocks`}
        className={SWITCH_ON_CLASS}
        style={{ ...caretChipStyle, ...(disabled ? { cursor: "not-allowed", opacity: 0.5 } : {}) }}
      >
        <CaretDownIcon size={12} aria-hidden="true" />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner align="start">
          <Popover.Popup aria-labelledby={titleId} style={{ width: 340, maxWidth: "calc(100vw - 24px)" }}>
            <div style={{ display: "grid", gap: 10 }}>
              <div style={{ ...rowStyle, gap: 8, justifyContent: "space-between" }}>
                <strong id={titleId}>
                  {fieldLabel} {grouped ? "sections" : "blocks"}
                </strong>
                <span style={{ display: "inline-flex", gap: 4 }}>
                  <Button size="sm" variant="ghost" disabled={disabled || picked.length === all.length} onClick={() => onChange(all)}>
                    All
                  </Button>
                  <Button size="sm" variant="ghost" disabled={disabled || picked.length === 0} onClick={() => onChange([])}>
                    None
                  </Button>
                </span>
              </div>
              <div
                role="group"
                aria-labelledby={titleId}
                style={{ display: "grid", gap: 6, maxHeight: 360, overflowY: "auto", padding: "2px 12px 2px 2px" }}
              >
                {grouped ? sections.map(sectionRows) : blocks.map((block) => blockRow(block, false))}
              </div>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

const labelStyle: CSSProperties = { alignItems: "center", display: "inline-flex", gap: 6, minWidth: 0 };
const nameStyle: CSSProperties = { maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" };
const metaStyle: CSSProperties = { ...mutedStyle, flex: "none", fontSize: "0.85em" };
const levelStyle: CSSProperties = { ...metaStyle, border: "1px solid currentColor", borderRadius: 4, padding: "0 4px" };

function toggled(set: ReadonlySet<string>, value: string): ReadonlySet<string> {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
}

/** Portable Text blocks show their text; other blocks show their EmDash block type. */
function blockDisplay(block: ContentBlockSummary, blockTypes: ReadonlyMap<string, BlockTypeDisplay>): BlockTypeDisplay {
  if (block.type === "block") {
    const heading = block.style !== undefined && /^h[1-6]$/.test(block.style);
    return { label: block.preview || "Empty paragraph", icon: heading ? TextHIcon : TextAlignLeftIcon };
  }
  if (block.type === "image") return { label: blockTypes.get("image")?.label ?? "Image", icon: ImageIcon };
  return blockTypes.get(block.type) ?? { label: block.type.charAt(0).toUpperCase() + block.type.slice(1), icon: CubeIcon };
}

/** EmDash's block type labels and Phosphor icons, resolved like its own block picker. Without schema access, slugs and cubes show. */
function useBlockTypes(): ReadonlyMap<string, BlockTypeDisplay> {
  const [blockTypes, setBlockTypes] = useState<ReadonlyMap<string, BlockTypeDisplay>>(new Map());
  useEffect(() => {
    let active = true;
    blockTypesRequest ??= loadBlockTypes();
    void blockTypesRequest.then((types) => {
      if (active) setBlockTypes(types);
    });
    return () => {
      active = false;
    };
  }, []);
  return blockTypes;
}

// shortcut: loaded once per admin page load, so block types edited meanwhile show after a reload.
let blockTypesRequest: Promise<ReadonlyMap<string, BlockTypeDisplay>> | undefined;

async function loadBlockTypes(): Promise<ReadonlyMap<string, BlockTypeDisplay>> {
  try {
    const types = await fetchBlockTypes();
    const icons: Record<string, unknown> = types.some(({ icon }) => icon !== undefined) ? await import("@phosphor-icons/react") : {};
    return new Map(types.map(({ slug, label, icon }) => [slug, { label, icon: phosphorIcon(icons, icon) }]));
  } catch {
    return new Map();
  }
}

function phosphorIcon(icons: Record<string, unknown>, name: string | undefined): Icon {
  if (name === undefined) return CubeIcon;
  const exportName = name
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join("");
  const candidate = icons[exportName];
  return isIcon(candidate) ? candidate : CubeIcon;
}

function isIcon(value: unknown): value is Icon {
  return typeof value === "object" && value !== null && "$$typeof" in value;
}
