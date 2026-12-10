import { Button, Checkbox, Popover } from "@cloudflare/kumo";
import { fetchBlockTypes } from "@emdash-cms/admin";
import { CaretDownIcon, CubeIcon, type Icon } from "@phosphor-icons/react";
import { useEffect, useId, useState, type ReactNode } from "react";

import type { ContentBlockSummary } from "../../../contracts.js";
import { caretChipStyle, mutedStyle, rowStyle, SWITCH_ON_CLASS } from "../../styles.js";

interface BlockTypeDisplay {
  label: string;
  icon: Icon;
}

/** The caret half of a selected block field's chip, opening its blocks. Unticking the last one turns the field off. */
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
  const toggle = (key: string, checked: boolean) => onChange(all.filter((each) => (each === key ? checked : picked.includes(each))));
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
          <Popover.Popup aria-labelledby={titleId} style={{ maxWidth: 360, minWidth: 260 }}>
            <div style={{ display: "grid", gap: 10 }}>
              <div style={{ ...rowStyle, gap: 8, justifyContent: "space-between" }}>
                <strong id={titleId}>{fieldLabel} blocks</strong>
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
                style={{ display: "grid", gap: 6, maxHeight: 320, overflowY: "auto", padding: 2 }}
              >
                {blocks.map((block) => {
                  const type = blockTypes.get(block.type);
                  const BlockIcon = type?.icon ?? CubeIcon;
                  return (
                    <Checkbox
                      key={block.key}
                      checked={picked.includes(block.key)}
                      disabled={disabled}
                      onCheckedChange={(checked) => toggle(block.key, checked)}
                      label={
                        <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                          <BlockIcon size={16} aria-hidden="true" />
                          {type?.label ?? block.type}
                          {block.preview === "" ? <span style={mutedStyle}>(no text)</span> : null}
                          {block.isNew ? <span style={mutedStyle}>· new</span> : null}
                        </span>
                      }
                    />
                  );
                })}
              </div>
              <small style={mutedStyle}>
                Blocks you don't pick keep their current translation. Blocks without text are copied as they are.
              </small>
            </div>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

/** EmDash's block type labels and Phosphor icons, resolved like its own block picker. Without schema access, slugs and cubes show. */
function useBlockTypes(): ReadonlyMap<string, BlockTypeDisplay> {
  const [blockTypes, setBlockTypes] = useState<ReadonlyMap<string, BlockTypeDisplay>>(new Map());
  useEffect(() => {
    let active = true;
    void (async () => {
      const types = await fetchBlockTypes();
      const icons: Record<string, unknown> = types.some(({ icon }) => icon !== undefined) ? await import("@phosphor-icons/react") : {};
      if (!active) return;
      setBlockTypes(new Map(types.map(({ slug, label, icon }) => [slug, { label, icon: phosphorIcon(icons, icon) }])));
    })().catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);
  return blockTypes;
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
